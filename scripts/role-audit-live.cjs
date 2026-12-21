#!/usr/bin/env node
/**
 * Read-only role audit: who actually controls each contract right now.
 * No transactions. No keys. Safe to run any time.
 *
 *   node scripts/role-audit-live.cjs [chainId]
 *
 * Defaults to OmniCoin L1 (88008). Prints one line per (contract, role, holder)
 * and flags any holder that is the retired deployer or a retired signer.
 *
 * Retired addresses come from Validator/scripts/lib/retired-signers.json plus
 * the additional historical signers discovered by the 2026-12-21 blast-radius
 * audit. Extend the lists when a key is retired.
 */
const { ethers } = require('ethers');
const fs = require('fs');
const path = require('path');

const RPC = {
  88008: 'https://rpc.omnicoin.net',
  43114: 'https://api.avax.network/ext/bc/C/rpc',
  11155111: 'https://ethereum-sepolia-rpc.publicnode.com',
};

// Load the canonical retired-signers list (keep this script portable when run
// from Coin/scripts; the file lives in Validator/scripts/lib).
const RETIRED = new Map();
const retiredPath = path.join(__dirname, '..', '..', 'Validator', 'scripts', 'lib', 'retired-signers.json');
if (fs.existsSync(retiredPath)) {
  const json = JSON.parse(fs.readFileSync(retiredPath, 'utf8'));
  for (const [addr, label] of Object.entries(json)) {
    if (addr.startsWith('0x')) RETIRED.set(addr.toLowerCase(), label);
  }
}
const EXTRA = {
  // Historical signers found in the 2026-12-21 blast-radius audit and the
  // security ledgers (not all are in retired-signers.json yet).
  '0x3bc58ff9182947f7ef2c96d119337f66da23c83f': 'old ENS CCIP signer (replaced 2026-12-14)',
  '0x5cfc6cead7480c5df9477ffa84feb618b37ce71b': 'old ENS CCIP signer (replaced 2026-12-14)',
  '0x6b40a90b0ee846b55dab7c654148606a8a372396': 'old ENS CCIP signer (replaced 2026-12-14)',
  '0xaabe5c78010c9f03d6b49da16127caa0ab2e065': 'old ENS CCIP signer (replaced 2026-12-14)',
  '0xb770e160cf83cc0c0785b693f0a8448fbf3fc066': 'old ENS CCIP signer (replaced 2026-12-14)',
  '0x5d1e9480761353434be4fe50a214b20cc5e94b27': 'initial ENS CCIP signer (superseded 2026-08-24)',
  '0xe13a2d66736805fd57f765e82370c5d7b0fbde54': 'legacy VERIFICATION_PRIVATE_KEY (legacy path latched off)',
  '0x7752b7335cc869baa8ad18675d43741afe32c834': 'old HL_BUILDER_PRIVATE_KEY (rotated 2026-12-15)',
  '0x8337b176f585b6616f0c87d9235645be24f87b1b': 'old ASTER_BUILDER_PRIVATE_KEY (rotated 2026-12-15)',
  '0x7f9dab90dd756863d9b4abef1b10f363e08d3fa8': 'old NODE_GAS_FAUCET_KEY (leaked, rotated 2026-11-28)',
  '0x9227aaf8dacbd5f5c82bf5c3ea7cbfa16a00b180': 'old cli-awm-relayer key (retired 2026-10-08)',
  '0xc2e3cc12db165879d9686c4ab485cb82bd77243e': 'old zara listing node (retired 2026-11-29)',
  '0x213490a7c0e1681ad4239fbbe829994aeeecd193': 'omnirick.pk legacy founder ops (copied 2026-11-15)',
};
for (const [addr, label] of Object.entries(EXTRA)) {
  if (!RETIRED.has(addr)) RETIRED.set(addr, label);
}
const isRetired = (a) => typeof a === 'string' && RETIRED.has(a.toLowerCase());
const mark = (a) => (isRetired(a) ? `${a}*` : a);

const ABI = [
  'function owner() view returns (address)',
  'function admin() view returns (address)',
  'function registrar() view returns (address)',
  'function pendingOwner() view returns (address)',
  'function DEFAULT_ADMIN_ROLE() view returns (bytes32)',
  'function getRoleMember(bytes32 role, uint256 index) view returns (address)',
  'function getRoleMemberCount(bytes32 role) view returns (uint256)',
  'function hasRole(bytes32 role, address account) view returns (bool)',
  'function PROPOSER_ROLE() view returns (bytes32)',
  'function EXECUTOR_ROLE() view returns (bytes32)',
  'function CANCELLER_ROLE() view returns (bytes32)',
  'function TIMELOCK_ADMIN_ROLE() view returns (bytes32)',
  'function OPERATOR_ROLE() view returns (bytes32)',
  'function getValidators() view returns (address[])',
  'function requiredSignatures() view returns (uint256)',
  // extended audit surfaces
  'function validators(address) view returns (bool)',
  'function getActiveNodes() view returns (address[])',
  'function getActiveNodes(uint8 nodeType, uint256 limit) view returns (address[])',
  'function eligibleSnapshot() view returns (address[])',
  'function trustedVerificationKey() view returns (address)',
  'function VALIDATOR_ROLE() view returns (bytes32)',
  'function KYC_ATTESTOR_ROLE() view returns (bytes32)',
  'function STAKING_POOL() view returns (address)',
  'function PROTOCOL_TREASURY() view returns (address)',
  'function ODDAO() view returns (address)',
  'function feeVault() view returns (address)',
  'function authorizedUpdater() view returns (address)',
  'function ADMIN() view returns (address)',
  'function deployer() view returns (address)',
  'function getSigners() view returns (address[])',
  'function legacyDisabled() view returns (bool)',
  'function committeeVerifier() view returns (address)',
];

const ROLE_NAMES = [
  'PROPOSER_ROLE', 'EXECUTOR_ROLE', 'CANCELLER_ROLE', 'TIMELOCK_ADMIN_ROLE',
  'OPERATOR_ROLE', 'DEFAULT_ADMIN_ROLE',
];

async function tryCall(contract, fn, ...args) {
  try {
    return await contract[fn](...args);
  } catch {
    return undefined;
  }
}

async function main() {
  const chainId = Number(process.argv[2] || 88008);
  if (chainId !== 88008) {
    throw new Error('This audit reads the OmniCoin L1 deployments file; pass 88008.');
  }
  const deploymentPath = path.join(__dirname, '..', 'deployments', 'mainnet.json');
  const dep = JSON.parse(fs.readFileSync(deploymentPath, 'utf8'));
  const c = dep.contracts || {};

  const targets = [
    ['OmniArbitration', c.OmniArbitration],
    ['PrivateDEX', c.PrivateDEX],
    ['PrivateDEXSettlement', c.PrivateDEXSettlement],
    ['RWAComplianceOracle', c.RWAComplianceOracle],
    ['PioneerAllowlist', c.PioneerAllowlist],
    ['OmniVotingPowerCap', c.OmniVotingPowerCap],
    ['EscrowV2', c.EscrowV2],
    ['UpdateRegistry', c.UpdateRegistry],
    ['OmniBonding', c.OmniBonding],
    ['OmniBondingV2', c.OmniBondingV2],
    ['LegacyBalanceClaim', c.LegacyBalanceClaim],
    ['ValidatorActivityLedger', c.ValidatorActivityLedger],
    ['EmergencyGuardian', c.EmergencyGuardian],
    ['OmniTimelockController', c.OmniTimelockController],
    ['OmniCore', c.OmniCore],
    ['Bootstrap', c.Bootstrap],
    ['OmniRegistration', c.OmniRegistration],
    ['RandomCommitteeVerifier', c.RandomCommitteeVerifier],
    ['RandomCommitteeVerifierV2', c.RandomCommitteeVerifierV2],
    ['OmniFractionalNFT', c.OmniFractionalNFT],
    ['ReputationCredential', c.ReputationCredential],
    ['NFTMarketplaceEscrowLegacy', c.NFTMarketplaceEscrowLegacy],
    ['OmniAccountFactory', c.OmniAccountFactory],
    ['OmniAttestationGateway', '0x633Ae1a137A658818513f16a5C041ac20a1862Ee'],
  ].filter(([, addr]) => typeof addr === 'string' && ethers.isAddress(addr));

  const provider = new ethers.JsonRpcProvider(RPC[chainId], undefined, {
    staticNetwork: true,
  });
  const net = await provider.getNetwork();
  console.log(`# chain ${net.chainId} via ${RPC[chainId]}\n`);

  const flagged = [];

  for (const [name, addr] of targets) {
    const ct = new ethers.Contract(addr, ABI, provider);
    console.log(`${name} ${addr}`);
    const singles = ['owner', 'admin', 'registrar', 'pendingOwner', 'trustedVerificationKey', 'STAKING_POOL', 'PROTOCOL_TREASURY', 'ODDAO', 'feeVault', 'authorizedUpdater', 'ADMIN', 'deployer', 'committeeVerifier'];
    for (const fn of singles) {
      if (!ct[fn]) continue;
      const v = await tryCall(ct, fn);
      if (typeof v === 'string' && ethers.isAddress(v) && v !== ethers.ZeroAddress) {
        if (isRetired(v)) flagged.push(`${name}.${fn}() = ${v} (${RETIRED.get(v.toLowerCase())})`);
        console.log(`  ${fn.padEnd(22)} ${mark(v)}`);
      }
    }
    for (const roleName of ROLE_NAMES) {
      const role = await tryCall(ct, roleName);
      if (!role) continue;
      const count = await tryCall(ct, 'getRoleMemberCount', role);
      if (count === undefined) continue;
      const members = [];
      for (let i = 0n; i < count; i++) {
        members.push(await tryCall(ct, 'getRoleMember', role, i));
      }
      const ret = members.filter((m) => isRetired(m));
      if (ret.length) flagged.push(`${name}.${roleName} holds retired key ${ret.join(',')}`);
      console.log(
        `  ${roleName.padEnd(22)} ${members.map(mark).join(', ') || '(none)'}`,
      );
    }
    // AccessControl roles that are not enumerable: check the tracked role ids
    // against every retired address with hasRole.
    if (name === 'OmniRegistration') {
      for (const roleName of ['VALIDATOR_ROLE', 'KYC_ATTESTOR_ROLE']) {
        const role = await tryCall(ct, roleName);
        if (!role) continue;
        const holders = [];
        for (const r of RETIRED.keys()) {
          if (await tryCall(ct, 'hasRole', role, r)) holders.push(r);
        }
        if (holders.length) flagged.push(`${name}.${roleName} holds retired key ${holders.join(',')}`);
        console.log(`  ${roleName.padEnd(22)} retired holders: ${holders.map(mark).join(', ') || '(none)'}`);
      }
    }
    if (name === 'Bootstrap') {
      for (const t of [0, 1, 2]) {
        let active;
        try { active = await ct['getActiveNodes(uint8,uint256)'](t, 0); } catch { active = undefined; }
        if (!Array.isArray(active)) continue;
        const ret = active.filter((a) => isRetired(a));
        if (ret.length) flagged.push(`${name}.getActiveNodes(${t}) includes retired ${ret.join(',')}`);
        console.log(`  activeNodes(type=${t})     ${active.map(mark).join(', ') || '(none)'}`);
      }
    }
    if (name === 'OmniCore') {
      const active = await tryCall(ct, 'getActiveNodes');
      if (Array.isArray(active)) {
        const ret = active.filter((a) => isRetired(a));
        if (ret.length) flagged.push(`${name}.getActiveNodes() includes retired ${ret.join(',')}`);
        console.log(`  getActiveNodes()       ${active.map(mark).join(', ')}`);
      }
      const retValidators = [];
      for (const r of RETIRED.keys()) {
        if (await tryCall(ct, 'validators', r)) retValidators.push(r);
      }
      if (retValidators.length) flagged.push(`${name}.validators[] true for retired ${retValidators.join(',')}`);
      console.log(`  isValidator(retired)   ${retValidators.map(mark).join(', ') || '(none)'}`);
    }
    if (name === 'RandomCommitteeVerifier' || name === 'RandomCommitteeVerifierV2') {
      const snap = await tryCall(ct, 'eligibleSnapshot');
      if (Array.isArray(snap)) {
        const ret = snap.filter((a) => isRetired(a));
        if (ret.length) flagged.push(`${name}.eligibleSnapshot() includes retired ${ret.join(',')}`);
        console.log(`  eligibleSnapshot()     ${snap.map(mark).join(', ')}`);
      }
    }
    if (name === 'OmniAttestationGateway') {
      const legacy = await tryCall(ct, 'legacyDisabled');
      console.log(`  legacyDisabled         ${String(legacy)}`);
    }
    if (name === 'UpdateRegistry') {
      const signers = await tryCall(ct, 'getSigners');
      if (Array.isArray(signers)) {
        const ret = signers.filter((a) => isRetired(a));
        if (ret.length) flagged.push(`${name}.signers includes retired ${ret.join(',')}`);
        console.log(`  getSigners()           ${signers.map(mark).join(', ')}`);
      }
    }
    // LegacyBalanceClaim authorizes an explicit validator array (not AccessControl).
    if (name === 'LegacyBalanceClaim') {
      const validators = await tryCall(ct, 'getValidators');
      const requiredSigs = await tryCall(ct, 'requiredSignatures');
      if (Array.isArray(validators)) {
        const rendered = validators.map(mark);
        console.log(`  validators(${validators.length})  ${rendered.join(', ')}`);
        console.log(`  requiredSignatures ${requiredSigs ?? '?'}`);
        for (const m of validators) {
          if (isRetired(m)) {
            flagged.push(`${name}.validators includes retired key ${m}`);
          }
        }
      }
    }
    console.log('');
  }

  console.log('## Summary — retired keys still holding authority');
  if (!flagged.length) console.log('  none');
  for (const f of [...new Set(flagged)]) console.log('  ' + f);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
