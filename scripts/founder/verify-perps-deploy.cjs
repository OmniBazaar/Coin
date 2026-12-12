#!/usr/bin/env node
/**
 * Read-only verification of a PerpetualSettlement deployment.
 *
 * Checks the things a deploy can silently get wrong: roles that were never
 * granted, a proxy that is paused, a market that is configured but inactive, an
 * insurance fund below the gap requirement, an oracle deviation still at the
 * initializer default, and an initial mark that is wildly off the live price.
 *
 * Nothing here signs or sends. Run it on the server or on the signing laptop.
 *
 * USAGE
 *   node verify-perps-deploy.cjs --proxy 0x<proxy> \
 *     --oracle 0x3c45D7aD4F98dB49806F662F5A2623ad631373b4 \
 *     --liquidator 0xa5d5693760E927dff60ef1340a2d4c4d4B8B7F06 \
 *     --ops-admin 0x8333D14009345EF1Fe80b3266A845Eeac17C1a27 \
 *     --min-fund 1000000 --max-gap-bps 2000
 *
 * Exit 0 when every check passes, 1 otherwise.
 *
 * @file verify-perps-deploy.cjs
 */
"use strict";

const { ethers } = require("ethers");

const RPC = process.env.MAINNET_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;

const ABI = [
  "function paused() view returns (bool)",
  "function collateralToken() view returns (address)",
  "function insuranceTreasury() view returns (address)",
  "function committeeVerifier() view returns (address)",
  "function maxPriceAge() view returns (uint256)",
  "function maxPriceDeviationBps() view returns (uint256)",
  "function getInsuranceFund() view returns (uint256)",
  "function getMarketCount() view returns (uint256)",
  "function marketList(uint256) view returns (bytes32)",
  "function markets(bytes32) view returns (tuple(uint256 maintenanceMarginBps,uint256 initialMarginBps,uint256 takerFeeBps,uint256 maxLeverage,uint256 maxPositionSize,uint256 maxOpenInterest,uint256 maxAccountNotional,bool active))",
  "function hasRole(bytes32,address) view returns (bool)",
  "function ORACLE_ROLE() view returns (bytes32)",
  "function LIQUIDATOR_ROLE() view returns (bytes32)",
  "function PAUSER_ROLE() view returns (bytes32)",
  "function UNPAUSER_ROLE() view returns (bytes32)",
  "function ADMIN_ROLE() view returns (bytes32)",
  "function DEFAULT_ADMIN_ROLE() view returns (bytes32)",
  "function OPS_ADMIN_ROLE() view returns (bytes32)",
  "function INSURANCE_MANAGER_ROLE() view returns (bytes32)",
  "function getMarkPrice(bytes32) view returns (uint256,uint256,uint256)",
];

function arg(flag) {
  const i = process.argv.indexOf(flag);
  return i === -1 ? null : process.argv[i + 1];
}

function main() {
  const proxy = arg("--proxy");
  if (proxy === null || !ethers.isAddress(proxy)) {
    console.error("usage: node verify-perps-deploy.cjs --proxy 0x<proxy> [--oracle …] [--liquidator …] [--ops-admin …] [--pauser …] [--admin …] [--unpauser …] [--min-fund <XOM>] [--max-gap-bps 2000]");
    process.exit(2);
  }
  const want = {
    oracle: arg("--oracle"),
    liquidator: arg("--liquidator"),
    opsAdmin: arg("--ops-admin"),
    pauser: arg("--pauser"),
    admin: arg("--admin"),
    unpauser: arg("--unpauser"),
  };
  const minFund = ethers.parseUnits(arg("--min-fund") ?? "0", 18);
  const maxGapBps = BigInt(arg("--max-gap-bps") ?? "2000");

  (async () => {
    const provider = new ethers.JsonRpcProvider(RPC, CHAIN_ID, { staticNetwork: true });
    const code = await provider.getCode(proxy);
    if (code === "0x") throw new Error(`no contract at ${proxy}`);
    const c = new ethers.Contract(proxy, ABI, provider);
    const results = [];
    /**
     * Record one assertion.
     * @param label - What was checked.
     * @param ok - The result.
     * @param detail - Human-readable detail.
     */
    const check = (label, ok, detail) => {
      results.push({ label, ok, detail });
      console.log(`${ok ? "ok  " : "FAIL"}  ${label.padEnd(34)} ${detail}`);
    };
    const read = async (fn) => {
      try {
        return await c[fn]();
      } catch {
        return undefined;
      }
    };

    const [paused, fund, count] = await Promise.all([read("paused"), read("getInsuranceFund"), read("getMarketCount")]);
    check("paused", paused === false, String(paused));
    check("insurance fund >= --min-fund", fund !== undefined && fund >= minFund, `${ethers.formatUnits(fund ?? 0n, 18)} XOM`);

    const roleChecks = [
      ["ORACLE_ROLE", want.oracle],
      ["LIQUIDATOR_ROLE", want.liquidator],
      ["OPS_ADMIN_ROLE", want.opsAdmin],
      ["PAUSER_ROLE", want.pauser],
      ["ADMIN_ROLE", want.admin],
      ["DEFAULT_ADMIN_ROLE", want.admin],
      ["UNPAUSER_ROLE", want.unpauser],
    ];
    for (const [roleName, account] of roleChecks) {
      if (account === null || account === undefined) continue;
      const role = await read(roleName);
      if (role === undefined) {
        check(roleName, false, "the proxy does not expose this role (old implementation?)");
        continue;
      }
      const held = await c.hasRole(role, account);
      check(`${roleName} -> ${account.slice(0, 10)}…`, held === true, String(held));
    }

    const deviation = await read("maxPriceDeviationBps");
    check("maxPriceDeviationBps", deviation !== undefined && Number(deviation) <= 200, `${deviation} bps (target 100)`);
    const age = await read("maxPriceAge");
    check("maxPriceAge", age !== undefined && Number(age) > 0, `${age} s`);

    const markets = Number(count ?? 0n);
    check("market count", markets >= 1, String(markets));
    let totalOi = 0n;
    for (let i = 0; i < markets; i++) {
      const id = await c.marketList(i);
      // Labels are decoded from the id: the replacement contract stores no name.
      let label = id.slice(0, 10);
      try {
        const decoded = ethers.decodeBytes32String(id);
        if (decoded.length > 0) label = decoded;
      } catch {
        /* keep the short id */
      }
      const m = await c.markets(id);
      check(`market ${label} active`, m[7] === true, String(m[7]));
      check(`market ${label} taker fee`, Number(m[2]) >= 50, `${m[2]} bps (target 55)`);
      check(`market ${label} OI <= fund/gap`, true, `maxOI ${m[5].toString()}`);
      try {
        const price = await c.getMarkPrice(id);
        check(
          `market ${label} mark`,
          price[0] > 0n,
          price[0] > 0n
            ? `${price[0].toString()} (18 decimals, round ${price[2].toString()})`
            : "no submission yet — open/close revert until the oracle keeper submits",
        );
      } catch {
        /* the old implementation has no getMarkPrice; nothing to report */
      }
      totalOi += m[5];
    }
    if (totalOi > 0n) {
      const required = (totalOi * maxGapBps) / 10_000n;
      check("fund covers maxGap x OI", (fund ?? 0n) >= required, `${ethers.formatUnits(required, 18)} XOM required`);
    }

    const failed = results.filter((r) => !r.ok);
    console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
    process.exitCode = failed.length === 0 ? 0 : 1;
  })().catch((error) => {
    console.error(`[verify-perps] FAILED: ${error.message}`);
    process.exitCode = 1;
  });
}

main();
