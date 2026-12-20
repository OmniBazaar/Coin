#!/usr/bin/env node
/**
 * Post-execution verification for liquidity-v2 governance proposals 30-34
 * (OmniCoin chain 88008). Read-only; exits 0 only when every post-condition
 * holds, otherwise prints each mismatch and exits 1.
 *
 * Usage:
 *   node scripts/governance/verify-liquidity-v2.mjs --item 30
 *   node scripts/governance/verify-liquidity-v2.mjs --item 31
 *   node scripts/governance/verify-liquidity-v2.mjs --item 32
 *   node scripts/governance/verify-liquidity-v2.mjs --item 33
 *   node scripts/governance/verify-liquidity-v2.mjs --item 34 \
 *     --oddao-before <wei> --pending-before <wei>
 *
 * Items map to the proposals created by propose-liquidity-v2.mjs:
 *   30 = 2.1 DEXSettlement feeRecipients -> OmniTreasuryV2 + apply +
 *        transferOwnership(successor)
 *   31 = 2.2 OmniValidatorRewards.setOverflowEnabled(false)
 *   32 = 2.3a StakingRewardPool ADMIN_ROLE(timelock) + tierAPR 1-4 = 0
 *   33 = 2.3b StakingRewardPool tierAPR 5 = 0 + durationBonusAPR 1-3 = 0
 *   34 = 2.5-bridge UnifiedFeeVault bridge pendingBridge(XOM) to ODDAO
 */
import { ethers } from "ethers";

const RPC_URL = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;

const GOVERNOR = "0xa812904860c615FeCE377F17F87670EcA0E0899c";
const TIMELOCK = "0x4f78386cA05E333639151fe0508b21D893CaD222";
const SUCCESSOR = "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e";
const DEX_SETTLEMENT = "0x6d846F3AD935AeBd2f245a04228B030949B6e761";
const UNIFIED_FEE_VAULT = "0xf702f60683c5AFd2351d0b0941c0AADEa62015e1";
const ODDAO_TREASURY = "0x664B6347a69A22b35348D42E4640CA92e1609378";
const OMNI_TREASURY_V2 = "0x17624a2DCCc71E4c35DA97d633025fE2badD3477";
const OVR = "0x6974F8c7712a4f294A1f66Efc16EC678AAB7b7F2";
const STAKING_POOL = "0xb53aDA994b2929228DfB9bc95A2151DE135E8A77";
const XOM = "0x1eE61487F08F715055358A1F020A86c9E571ED78";
const EXPECTED_BRIDGE_AMOUNT = 420261795056614443491284n;

const ADMIN_ROLE = ethers.keccak256(ethers.toUtf8Bytes("ADMIN_ROLE"));
const BRIDGE_ROLE = ethers.keccak256(ethers.toUtf8Bytes("BRIDGE_ROLE"));

const GOVERNOR_ABI = [
  "function state(uint256) view returns (uint8)",
  "function getActions(uint256) view returns (address[] targets, uint256[] values, bytes[] calldatas, bytes32 descriptionHash)",
];
const DEX_ABI = [
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
  "function feeRecipients() view returns (address liquidityPool, address feeVault, address oddaoTreasury)",
  "function feeRecipientsTimelockExpiry() view returns (uint256)",
];
const OVR_ABI = ["function overflowEnabled() view returns (bool)"];
const STAKING_ABI = [
  "function hasRole(bytes32,address) view returns (bool)",
  "function tierAPR(uint256) view returns (uint256)",
  "function durationBonusAPR(uint256) view returns (uint256)",
];
const VAULT_ABI = [
  "function hasRole(bytes32,address) view returns (bool)",
  "function pendingBridge(address) view returns (uint256)",
  "function bridgeDestination() view returns (address)",
];
const ERC20_ABI = ["function balanceOf(address) view returns (uint256)"];

function parseArgs() {
  const argv = process.argv.slice(2);
  const out = { item: 0, oddaoBefore: null, pendingBefore: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--item") out.item = Number(argv[++i]);
    else if (a === "--oddao-before") out.oddaoBefore = BigInt(argv[++i]);
    else if (a === "--pending-before") out.pendingBefore = BigInt(argv[++i]);
    else throw new Error(`unknown argument: ${a}`);
  }
  if (![30, 31, 32, 33, 34].includes(out.item)) {
    throw new Error("pass --item 30|31|32|33|34");
  }
  return out;
}

async function main() {
  const { item, oddaoBefore, pendingBefore } = parseArgs();
  const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID);
  const net = await provider.getNetwork();
  if (Number(net.chainId) !== CHAIN_ID) throw new Error(`wrong chain ${net.chainId}`);
  const head = await provider.getBlock("latest");
  const gov = new ethers.Contract(GOVERNOR, GOVERNOR_ABI, provider);
  const state = Number(await gov.state(item));
  const failures = [];
  const checks = [];
  function check(cond, label, detail) {
    checks.push(`${cond ? "PASS" : "FAIL"} ${label}${detail ? ` (${detail})` : ""}`);
    if (!cond) failures.push(`${label}${detail ? `: ${detail}` : ""}`);
  }

  console.log(`[verify-liquidity-v2] chain ${CHAIN_ID} block ${head.number} ${new Date(head.timestamp * 1000).toISOString()}`);
  console.log(`[verify-liquidity-v2] proposal ${item} state=${state} (5=Executed)`);
  check(state === 5, `proposal ${item} state is Executed`, `state=${state}`);

  if (item === 30) {
    const dex = new ethers.Contract(DEX_SETTLEMENT, DEX_ABI, provider);
    const owner = await dex.owner();
    const pendingOwner = await dex.pendingOwner();
    const feeRecipients = await dex.feeRecipients();
    const expiry = await dex.feeRecipientsTimelockExpiry();
    check(owner.toLowerCase() === TIMELOCK.toLowerCase(), "DEXSettlement owner is still timelock", owner);
    check(pendingOwner.toLowerCase() === SUCCESSOR.toLowerCase(), "DEXSettlement pendingOwner is successor", pendingOwner);
    check(
      feeRecipients[0].toLowerCase() === OMNI_TREASURY_V2.toLowerCase(),
      "feeRecipients.liquidityPool is OmniTreasuryV2",
      feeRecipients[0],
    );
    check(
      feeRecipients[1].toLowerCase() === UNIFIED_FEE_VAULT.toLowerCase(),
      "feeRecipients.feeVault is UnifiedFeeVault",
      feeRecipients[1],
    );
    check(
      feeRecipients[2].toLowerCase() === ODDAO_TREASURY.toLowerCase(),
      "feeRecipients.oddaoTreasury is ODDAO",
      feeRecipients[2],
    );
    check(expiry === 0n, "feeRecipientsTimelockExpiry is 0", expiry.toString());
  }

  if (item === 31) {
    const ovr = new ethers.Contract(OVR, OVR_ABI, provider);
    const enabled = await ovr.overflowEnabled();
    check(enabled === false, "OmniValidatorRewards.overflowEnabled is false", String(enabled));
  }

  if (item === 32) {
    const staking = new ethers.Contract(STAKING_POOL, STAKING_ABI, provider);
    const timelockAdmin = await staking.hasRole(ADMIN_ROLE, TIMELOCK);
    check(timelockAdmin === true, "StakingRewardPool timelock has ADMIN_ROLE", String(timelockAdmin));
    for (let t = 1; t <= 4; t += 1) {
      const apr = await staking.tierAPR(t);
      check(apr === 0n, `StakingRewardPool tierAPR(${t}) is 0`, apr.toString());
    }
  }

  if (item === 33) {
    const staking = new ethers.Contract(STAKING_POOL, STAKING_ABI, provider);
    const timelockAdmin = await staking.hasRole(ADMIN_ROLE, TIMELOCK);
    check(timelockAdmin === true, "StakingRewardPool timelock has ADMIN_ROLE", String(timelockAdmin));
    for (let t = 1; t <= 5; t += 1) {
      const apr = await staking.tierAPR(t);
      check(apr === 0n, `StakingRewardPool tierAPR(${t}) is 0`, apr.toString());
    }
    for (let t = 0; t <= 3; t += 1) {
      const bonus = await staking.durationBonusAPR(t);
      check(bonus === 0n, `StakingRewardPool durationBonusAPR(${t}) is 0`, bonus.toString());
    }
  }

  if (item === 34) {
    const vault = new ethers.Contract(UNIFIED_FEE_VAULT, VAULT_ABI, provider);
    const xom = new ethers.Contract(XOM, ERC20_ABI, provider);
    const timelockBridge = await vault.hasRole(BRIDGE_ROLE, TIMELOCK);
    check(timelockBridge === false, "UnifiedFeeVault timelock BRIDGE_ROLE is false", String(timelockBridge));
    const dest = await vault.bridgeDestination();
    check(dest.toLowerCase() === ODDAO_TREASURY.toLowerCase(), "bridgeDestination is ODDAO treasury", dest);

    // Bind the expected amount to the executed proposal calldata itself.
    const actions = await gov.getActions(item);
    const bridgeCalldata = actions.calldatas.find((c) => c.slice(0, 10).toLowerCase() === "0x11edfb90");
    check(bridgeCalldata !== undefined, "proposal 34 contains bridgeToTreasury calldata (0x11edfb90)");
    if (bridgeCalldata !== undefined) {
      const [token, amount, target] = ethers.AbiCoder.defaultAbiCoder().decode(
        ["address", "uint256", "address"],
        "0x" + bridgeCalldata.slice(10),
      );
      check(token.toLowerCase() === XOM.toLowerCase(), "bridgeToTreasury token is XOM", token);
      check(amount === EXPECTED_BRIDGE_AMOUNT, "bridgeToTreasury amount is exact", amount.toString());
      check(target.toLowerCase() === ODDAO_TREASURY.toLowerCase(), "bridgeToTreasury destination is ODDAO", target);
    }

    const oddaoAfter = await xom.balanceOf(ODDAO_TREASURY);
    const pendingAfter = await vault.pendingBridge(XOM);
    if (oddaoBefore !== null) {
      const delta = oddaoAfter - oddaoBefore;
      check(delta === EXPECTED_BRIDGE_AMOUNT, "ODDAO XOM delta equals bridged amount", delta.toString());
    } else {
      check(false, "ODDAO pre-execution balance was not supplied (--oddao-before)");
    }
    if (pendingBefore !== null) {
      const decrease = pendingBefore - pendingAfter;
      check(decrease === EXPECTED_BRIDGE_AMOUNT, "pendingBridge(XOM) decreased by bridged amount", decrease.toString());
    } else {
      check(false, "pendingBridge(XOM) pre-execution value was not supplied (--pending-before)");
    }
    console.log(`[verify-liquidity-v2] ODDAO XOM after=${oddaoAfter.toString()} pendingBridge(XOM) after=${pendingAfter.toString()}`);
  }

  for (const line of checks) console.log(`[verify-liquidity-v2] ${line}`);
  if (failures.length > 0) {
    console.error(`[verify-liquidity-v2] FAILED (${failures.length}): ${failures.join("; ")}`);
    process.exit(1);
  }
  console.log(`[verify-liquidity-v2] OK proposal ${item} post-conditions satisfied`);
}

main().catch((err) => {
  console.error(`[verify-liquidity-v2] ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
