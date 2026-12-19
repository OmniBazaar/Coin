#!/usr/bin/env node
/**
 * Liquidity v2 (CSW 2) governance proposal builder — OmniCoin L1 (chain 88008).
 *
 * Items (founder-approved CSW-A direction; NO transaction is ever sent without
 * a separate broadcast CSW):
 *   2.1  ROUTINE  DEXSettlement: repoint feeRecipients.liquidityPool from pool 6
 *        (LiquidityOverflowPool) to OmniTreasuryV2, apply, and transfer
 *        ownership of DEXSettlement to the cold successor key (pendingOwner;
 *        the successor must call acceptOwnership() from the founder laptop).
 *   2.2  ROUTINE  OmniValidatorRewards.setOverflowEnabled(false) — stop routing
 *        overflow to pool 6. Staker claims/unstake stay open.
 *   2.3a CRITICAL StakingRewardPool wind-down part 1 (OmniGovernance
 *        MAX_ACTIONS = 10): grant ADMIN_ROLE to the timelock and zero tier APRs
 *        1-4 (1 + 4*2 = 9 actions). Create 2.3b at the same time; it must not
 *        execute before 2.3a (timelock only gains ADMIN_ROLE when 2.3a runs).
 *   2.3b ROUTINE  StakingRewardPool wind-down part 2 (8 actions): zero tier APR
 *        5 and duration-bonus APRs 1-3. All selectors are routine (48 h). Its
 *        48 h timelock elapses before 2.3a's 7-day critical timelock, so after
 *        2.3a executes the executor can execute 2.3b immediately (same day).
 *        APR_TIMELOCK_DELAY == 0, so each propose+execute pair runs in one batch.
 *        Claims/principal stay untouched.
 *   2.5-bridge CRITICAL UnifiedFeeVault interim bridge: grant BRIDGE_ROLE to the
 *        timelock, bridge the current ODDAO share pendingBridge[XOM] to the
 *        pinned bridgeDestination, then revoke the temporary role. This is the
 *        interim op for the 420,261.80 XOM pendingBridge; the token-aware UUPS
 *        upgrade remains a separate audited critical proposal.
 *
 * USAGE (founder laptop, PowerShell, from C:\Users\rickc\ob-keys):
 *   node propose-liquidity-v2.mjs --item 2.1            # dry run, sends nothing
 *   node propose-liquidity-v2.mjs --item 2.1 --execute  # sends the proposal
 *   --item 2.1 | 2.2 | 2.3a | 2.3b | 2.5-bridge
 *   --key-dir <path>  (default: current directory; treasury key selected by
 *                      DERIVED ADDRESS, never by file name)
 *
 * Read-only prechecks run before the governor dry-run call. Nothing is sent
 * without --execute.
 */
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

const RPC_URL = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
const GAS_PRICE = BigInt(process.env.OB_GAS_PRICE_WEI || "2");

const GOVERNOR = "0xa812904860c615FeCE377F17F87670EcA0E0899c";
const TIMELOCK = "0x4f78386cA05E333639151fe0508b21D893CaD222";
const TREASURY = "0x5169ce023c76f516710395BDad053d935C054aa2";
const SUCCESSOR = "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e";

const DEX_SETTLEMENT = "0x6d846F3AD935AeBd2f245a04228B030949B6e761";
const UNIFIED_FEE_VAULT = "0xf702f60683c5AFd2351d0b0941c0AADEa62015e1";
const ODDAO_TREASURY = "0x664B6347a69A22b35348D42E4640CA92e1609378";
const OMNI_TREASURY_V2 = "0x17624a2DCCc71E4c35DA97d633025fE2badD3477";
const OVERFLOW_POOL = "0x3e3FB3416236fCab0dB9A45171c5532Aff665EC8";
const OVR = "0x6974F8c7712a4f294A1f66Efc16EC678AAB7b7F2";
const STAKING_POOL = "0xb53aDA994b2929228DfB9bc95A2151DE135E8A77";
const XOM = "0x1eE61487F08F715055358A1F020A86c9E571ED78";

const ROUTINE = 0;
const CRITICAL = 1;
const ADMIN_ROLE = ethers.keccak256(ethers.toUtf8Bytes("ADMIN_ROLE"));
const BRIDGE_ROLE = ethers.keccak256(ethers.toUtf8Bytes("BRIDGE_ROLE"));

const GOVERNOR_ABI = [
  "function propose(uint8 proposalType, address[] targets, uint256[] values, bytes[] calldatas, string description) returns (uint256)",
  "function proposalCount() view returns (uint256)",
  "function getActions(uint256) view returns (address[] targets, uint256[] values, bytes[] calldatas, bytes32 descriptionHash)",
];
const DEX_ABI = [
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
  "function feeRecipients() view returns (address liquidityPool, address feeVault, address oddaoTreasury)",
  "function feeRecipientsTimelockExpiry() view returns (uint256)",
  "function scheduleFeeRecipients(address,address,address)",
  "function applyFeeRecipients()",
  "function transferOwnership(address)",
];
const OVR_ABI = [
  "function overflowEnabled() view returns (bool)",
  "function overflowPool() view returns (address)",
  "function setOverflowEnabled(bool)",
];
const STAKING_ABI = [
  "function DEFAULT_ADMIN_ROLE() view returns (bytes32)",
  "function hasRole(bytes32,address) view returns (bool)",
  "function tierAPR(uint256) view returns (uint256)",
  "function durationBonusAPR(uint256) view returns (uint256)",
  "function grantRole(bytes32,address)",
  "function proposeTierAPR(uint256,uint256)",
  "function proposeDurationBonusAPR(uint256,uint256)",
  "function executeAPRChange()",
];
const VAULT_ABI = [
  "function DEFAULT_ADMIN_ROLE() view returns (bytes32)",
  "function hasRole(bytes32,address) view returns (bool)",
  "function pendingBridge(address) view returns (uint256)",
  "function bridgeDestination() view returns (address)",
  "function paused() view returns (bool)",
  "function grantRole(bytes32,address)",
  "function revokeRole(bytes32,address)",
  "function bridgeToTreasury(address,uint256,address)",
];

function log(m) {
  console.log(`[liquidity-v2] ${m}`);
}
function assert(cond, msg) {
  if (!cond) throw new Error(`STOP: ${msg}`);
}

function parseArgs() {
  const argv = process.argv.slice(2);
  const itemIdx = argv.indexOf("--item");
  const item =
    itemIdx >= 0 ? argv[itemIdx + 1] : argv.find((a) => a.startsWith("--item="))?.slice(7);
  const keyDirIdx = argv.indexOf("--key-dir");
  const keyDir =
    keyDirIdx >= 0
      ? argv[keyDirIdx + 1]
      : argv.find((a) => a.startsWith("--key-dir="))?.slice(10) ?? process.cwd();
  return { item: String(item || ""), execute: argv.includes("--execute"), keyDir };
}

function keyByAddress(keyDir, wanted) {
  for (const name of fs.readdirSync(keyDir)) {
    if (!name.toLowerCase().endsWith(".pk")) continue;
    const raw = fs
      .readFileSync(path.join(keyDir, name), "utf8")
      .trim()
      .replace(/^["']|["']$/g, "");
    const hex = raw.startsWith("0x") ? raw : `0x${raw}`;
    if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) continue;
    const wallet = new ethers.Wallet(hex);
    if (wallet.address.toLowerCase() === wanted.toLowerCase()) {
      return { wallet, file: name };
    }
  }
  throw new Error(`no .pk in ${keyDir} derives ${wanted}`);
}

async function buildItem(item, provider) {
  const dex = new ethers.Contract(DEX_SETTLEMENT, DEX_ABI, provider);
  const ovr = new ethers.Contract(OVR, OVR_ABI, provider);
  const staking = new ethers.Contract(STAKING_POOL, STAKING_ABI, provider);
  const vault = new ethers.Contract(UNIFIED_FEE_VAULT, VAULT_ABI, provider);

  if (item === "2.1") {
    const owner = await dex.owner();
    const feeRecipients = await dex.feeRecipients();
    const expiry = await dex.feeRecipientsTimelockExpiry();
    assert(owner.toLowerCase() === TIMELOCK.toLowerCase(), `DEX owner is ${owner}, expected timelock`);
    assert(
      feeRecipients[0].toLowerCase() === OVERFLOW_POOL.toLowerCase(),
      `liquidityPool already ${feeRecipients[0]}`,
    );
    assert(feeRecipients[1].toLowerCase() === UNIFIED_FEE_VAULT.toLowerCase(), "feeVault mismatch");
    assert(feeRecipients[2].toLowerCase() === ODDAO_TREASURY.toLowerCase(), "oddaoTreasury mismatch");
    assert(expiry === 0n, "pending feeRecipients change exists");

    const liq = [OMNI_TREASURY_V2, UNIFIED_FEE_VAULT, ODDAO_TREASURY];
    const dexIface = new ethers.Interface(DEX_ABI);
    return {
      label: "2.1 DEX fee recipient repoint + ownership transfer",
      type: ROUTINE,
      targets: [DEX_SETTLEMENT, DEX_SETTLEMENT, DEX_SETTLEMENT],
      values: [0n, 0n, 0n],
      calldatas: [
        dexIface.encodeFunctionData("scheduleFeeRecipients", liq),
        dexIface.encodeFunctionData("applyFeeRecipients", []),
        dexIface.encodeFunctionData("transferOwnership", [SUCCESSOR]),
      ],
      description:
        "Liquidity v2 (2.1): DEXSettlement feeRecipients.liquidityPool " +
        `${OVERFLOW_POOL} -> OmniTreasuryV2 ${OMNI_TREASURY_V2} (feeVault ${UNIFIED_FEE_VAULT}, ` +
        `oddaoTreasury ${ODDAO_TREASURY} unchanged), apply, and transferOwnership to successor ` +
        `${SUCCESSOR}. Stops routing the 70% net DEX fee share to pool 6. ` +
        "No fee rate change; no upgrade; successor must acceptOwnership() from the laptop.",
    };
  }

  if (item === "2.2") {
    const enabled = await ovr.overflowEnabled();
    const pool = await ovr.overflowPool();
    assert(enabled === true, "overflow already disabled");
    assert(pool.toLowerCase() === OVERFLOW_POOL.toLowerCase(), "overflowPool is not pool 6");
    const ovrIface = new ethers.Interface(OVR_ABI);
    return {
      label: "2.2 disable overflow routing to pool 6",
      type: ROUTINE,
      targets: [OVR],
      values: [0n],
      calldatas: [ovrIface.encodeFunctionData("setOverflowEnabled", [false])],
      description:
        "Liquidity v2 (2.2): OmniValidatorRewards.setOverflowEnabled(false). " +
        `Overflow stays in OmniValidatorRewards; no new rewards accrue to LiquidityOverflowPool ` +
        `pool 6 (${OVERFLOW_POOL}). Existing stake claims and unstake remain open. ` +
        "Validator fixed rewards are unchanged. Reversible by routine governance.",
    };
  }

  if (item === "2.3a" || item === "2.3b") {
    const dar = await staking.DEFAULT_ADMIN_ROLE();
    const timelockIsAdmin = await staking.hasRole(dar, TIMELOCK);
    const timelockHasAdminRole = await staking.hasRole(ADMIN_ROLE, TIMELOCK);
    assert(timelockIsAdmin, "timelock is not DEFAULT_ADMIN_ROLE on StakingRewardPool");
    assert(!timelockHasAdminRole, "timelock already holds ADMIN_ROLE");
    const tierRows = [];
    for (let t = 1; t <= 5; t++) tierRows.push((await staking.tierAPR(t)).toString());
    const durRows = [];
    for (let t = 0; t <= 3; t++) durRows.push((await staking.durationBonusAPR(t)).toString());

    const iface = new ethers.Interface(STAKING_ABI);
    const actions = [];
    if (item === "2.3a") {
      actions.push(iface.encodeFunctionData("grantRole", [ADMIN_ROLE, TIMELOCK]));
      for (let t = 1; t <= 4; t++) {
        actions.push(iface.encodeFunctionData("proposeTierAPR", [t, 0]));
        actions.push(iface.encodeFunctionData("executeAPRChange", []));
      }
      return {
        label: "2.3a StakingRewardPool wind-down part 1 (grant ADMIN_ROLE + tiers 1-4)",
        type: CRITICAL,
        targets: actions.map(() => STAKING_POOL),
        values: actions.map(() => 0n),
        calldatas: actions,
        precheck: `tierAPR(1..5)=[${tierRows.join(",")}] durationBonusAPR(0..3)=[${durRows.join(",")}]`,
        description:
          "Liquidity v2 (2.3a): wind down platform-set XOM staking yield, part 1 of 2. " +
          `Grant ADMIN_ROLE to timelock ${TIMELOCK} on StakingRewardPool ${STAKING_POOL}, then set ` +
          "tier APR tiers 1-4 to zero in the same batch. Do not execute 2.3b before this proposal. " +
          "Claims, withdrawals, and principal are untouched; no pause; no upgrade.",
      };
    }
    for (let t = 5; t <= 5; t++) {
      actions.push(iface.encodeFunctionData("proposeTierAPR", [t, 0]));
      actions.push(iface.encodeFunctionData("executeAPRChange", []));
    }
    for (let t = 1; t <= 3; t++) {
      actions.push(iface.encodeFunctionData("proposeDurationBonusAPR", [t, 0]));
      actions.push(iface.encodeFunctionData("executeAPRChange", []));
    }
    return {
      label: "2.3b StakingRewardPool wind-down part 2 (tier 5 + duration bonuses)",
      type: ROUTINE,
      targets: actions.map(() => STAKING_POOL),
      values: actions.map(() => 0n),
      calldatas: actions,
      precheck: `tierAPR(1..5)=[${tierRows.join(",")}] durationBonusAPR(0..3)=[${durRows.join(",")}]`,
      description:
        "Liquidity v2 (2.3b): wind down platform-set XOM staking yield, part 2 of 2. " +
        "Set tier APR tier 5 and duration-bonus APR tiers 1-3 to zero. " +
        "Execute ONLY after proposal 2.3a has executed (timelock must hold ADMIN_ROLE). " +
        "Claims, withdrawals, and principal are untouched; no pause; no upgrade.",
    };
  }

  if (item === "2.5-bridge") {
    const dar = await vault.DEFAULT_ADMIN_ROLE();
    const timelockIsAdmin = await vault.hasRole(dar, TIMELOCK);
    const timelockHasBridge = await vault.hasRole(BRIDGE_ROLE, TIMELOCK);
    const pending = await vault.pendingBridge(XOM);
    const dest = await vault.bridgeDestination();
    const paused = await vault.paused();
    const xom = new ethers.Contract(XOM, ["function balanceOf(address) view returns (uint256)"], provider);
    const balance = await xom.balanceOf(UNIFIED_FEE_VAULT);
    assert(timelockIsAdmin, "timelock is not DEFAULT_ADMIN_ROLE on UnifiedFeeVault");
    assert(!timelockHasBridge, "timelock already holds BRIDGE_ROLE");
    assert(dest.toLowerCase() === ODDAO_TREASURY.toLowerCase(), "bridgeDestination mismatch");
    assert(!paused, "vault is paused");
    assert(pending > 0n, "pendingBridge(XOM) is zero");
    assert(balance >= pending, "vault XOM balance below pendingBridge");
    const iface = new ethers.Interface(VAULT_ABI);
    return {
      label: "2.5-interim bridge ODDAO pending XOM share to pinned treasury",
      type: CRITICAL,
      targets: [UNIFIED_FEE_VAULT, UNIFIED_FEE_VAULT, UNIFIED_FEE_VAULT],
      values: [0n, 0n, 0n],
      calldatas: [
        iface.encodeFunctionData("grantRole", [BRIDGE_ROLE, TIMELOCK]),
        iface.encodeFunctionData("bridgeToTreasury", [XOM, pending, dest]),
        iface.encodeFunctionData("revokeRole", [BRIDGE_ROLE, TIMELOCK]),
      ],
      precheck: `pendingBridge(XOM)=${pending.toString()} destination=${dest}`,
      description:
        "Liquidity v2 (2.5 interim): bridge the ODDAO share held by UnifiedFeeVault " +
        `${UNIFIED_FEE_VAULT} to the pinned ODDAO treasury ${dest}. Amount = pendingBridge(XOM) = ` +
        `${pending.toString()}. Temporary BRIDGE_ROLE grant to timelock ${TIMELOCK} is revoked in the ` +
        "same batch. Token-aware vault upgrade remains a separate audited proposal.",
    };
  }

  throw new Error("pass --item 2.1 | 2.2 | 2.3a | 2.3b | 2.5-bridge");
}

async function main() {
  const { item, execute, keyDir } = parseArgs();
  const provider = new ethers.JsonRpcProvider(RPC_URL, 88008);
  const proposal = await buildItem(item, provider);

  log(`item: ${proposal.label}`);
  log(`proposalType: ${proposal.type === CRITICAL ? "CRITICAL(1)" : "ROUTINE(0)"}`);
  if (proposal.precheck) log(proposal.precheck);
  proposal.targets.forEach((t, i) => {
    log(`action ${i + 1}: target=${t} value=0 calldata=${proposal.calldatas[i]}`);
  });

  const governorIface = new ethers.Interface(GOVERNOR_ABI);
  const data = governorIface.encodeFunctionData("propose", [
    proposal.type,
    proposal.targets,
    proposal.values,
    proposal.calldatas,
    proposal.description,
  ]);
  const returned = await provider.call({ from: TREASURY, to: GOVERNOR, data });
  const nextId = BigInt(returned);
  log(`governor dry-run passed; proposal would be id ${nextId.toString()}`);

  if (!execute) {
    log("no transaction sent; add --execute on the founder laptop to send");
    return;
  }
  const { wallet, file } = keyByAddress(keyDir, TREASURY);
  log(`using key file ${file}`);
  const signer = wallet.connect(provider);
  const governor = new ethers.Contract(GOVERNOR, GOVERNOR_ABI, signer);
  const before = await governor.proposalCount();
  const tx = await governor.propose(
    proposal.type,
    proposal.targets,
    proposal.values,
    proposal.calldatas,
    proposal.description,
    { gasPrice: GAS_PRICE },
  );
  log(`propose sent ${tx.hash}`);
  const receipt = await tx.wait();
  if (!receipt || receipt.status !== 1) throw new Error(`propose reverted in ${tx.hash}`);
  const id = before + 1n;
  const actions = await governor.getActions(id);
  if (
    actions.targets.length !== proposal.targets.length ||
    actions.calldatas.some((c, i) => c.toLowerCase() !== proposal.calldatas[i].toLowerCase())
  ) {
    throw new Error("proposal action read-back mismatch");
  }
  log(`proposal ${id.toString()} created and read back; ${tx.hash}`);
}

main().catch((err) => {
  console.error(`[liquidity-v2] ERROR: ${err.message}`);
  process.exit(1);
});
