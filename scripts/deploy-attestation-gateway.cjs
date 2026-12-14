#!/usr/bin/env node
/**
 * Deploy a successor-owned replacement for the OmniCoin KYC attestation gateway.
 *
 * Why: the live gateway `0x633Ae1a137A658818513f16a5C041ac20a1862Ee` is owned by
 * the compromised deployer `0x021868f2E3D49C059EF52B539AAa933B437e0321`, and
 * OmniRegistration/KYCTiers can only be repointed by their timelock admin via
 * OmniGovernance. The replacement gateway itself is NOT a timelock contract:
 * under the founder-authorized Pioneer rule it is owned by the cold successor
 * `0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e`, who configures it before any
 * governance action repoints the consumers.
 *
 * Constructor: OmniAttestationGateway(owner_ = successor, guardian_ = successor,
 * trustedKey = address(0)).
 * Then owner calls, in order:
 *   1. setApprovedVerifierVersion("random-committee-ecdsa-v3-pinned", true)
 *   2. setCommitteeVerifier(0x543af7B01261a561e74744f7cb0851f3FFDDb90d)
 *   3. setAuthorizedConsumer(OmniRegistration, true)
 *   4. setAuthorizedConsumer(OmniRegistrationKYCTiers, true)
 *   5. disableLegacyPath()
 *
 * Usage (dry run is read-only, no key needed):
 *   node scripts/deploy-attestation-gateway.cjs [--key-dir C:\Users\rickc\ob-keys] [--execute]
 *
 * 🛑 Keys are found by DERIVED ADDRESS, never by file name. No key is printed.
 */
"use strict";

const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");
const { ethers } = require("ethers");

const DEFAULT_RPC = "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const SUCCESSOR = "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e";
const OLD_GATEWAY = "0x633Ae1a137A658818513f16a5C041ac20a1862Ee";
const OMNI_REGISTRATION = "0x2B05cbA7740EE483f6151Fa40CF5D48C45A1AD88";
const OMNI_KYCTIERS = "0x78851a03D8A8D72661C119E32Fad32874c5F1c0B";
const VERIFIER = "0x543af7B01261a561e74744f7cb0851f3FFDDb90d";
const VERIFIER_VERSION = "random-committee-ecdsa-v3-pinned";
const MIN_ATTESTERS = 4n;
const MAX_FEE_PER_GAS = 100n;
const BYTECODE = "0x60803461013e57601f61155f38819003918201601f19168301916001600160401b038311848410176101435780849260609460405283398101031261013e5761004781610159565b90610060604061005960208401610159565b9201610159565b916001600160a01b03908116801561012557817f72880ed3e24593b48f7bc8df24445f8931052516319fd56bcd2fc7f339a20c259260018060a01b031994856001541660015560009382855482898216178755167f8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e08680a31694858560065416176006551680936002541617600255604051937fe6c09ffe4572dc9ceaa5ddde4ae41befa655d6fdfe8052077af0970f700e942e8280a280a26113f1908161016e8239f35b604051631e4fbdf760e01b815260006004820152602490fd5b600080fd5b634e487b7160e01b600052604160045260246000fd5b51906001600160a01b038216820361013e5756fe6080604081815260048036101561001557600080fd5b600092833560e01c9081630705584014610e89575080630979a0ca14610b30578063174fbaf214610b045780632a40810814610a595780632c421caa146109c75780632f0d97d11461099e5780633f4ba83a1461092f5780633f6f2feb1461090b57806341fe0f7114610872578063452a9320146108495780634f2ac36a146107dc5780635c975abb146107b5578063715018a61461075057806379ba5097146106ce57806383f412ce146106a25780638456cb59146106085780638a0dac4a1461058e5780638da5cb5b1461056657806393b9aeb01461053d578063aad4ee01146104ec578063d4140c27146104cd578063e30c3978146104a0578063e76e69fe14610438578063ed2e4715146101df578063f2fde38b1461016f5763feb617241461014157600080fd5b3461016b57602036600319011261016b57816020938260ff93358252855220541690519015158152f35b8280fd5b83346101dc5760203660031901126101dc57610189610ec4565b6101916110be565b600180546001600160a01b0319166001600160a01b0392831690811790915582549091167f38d16b8cac22d99fc7c124b9cd0de2d3fa1faef420bfe791d8c362d765e227008380a380f35b80fd5b503461016b57602090816003193601126104345780356001600160a01b0381169390848103610430576102106110be565b841561042257815163a3f966a960e01b815286818581895afa90811561041857879161039b575b5080519085810191822088526007865260ff8489205416156103605750506102676102618261111a565b9161117e565b81158015610358575b6103495781811061032f5750508051637b7a91dd60e01b815283818481885afa9384156103255786946102f1575b505082156102e4575050600380546001600160a01b031916831790556009557f60ac7b9734329258798adf3df6d0660ac3d3407beabd810b223a05cd79ee2fb68280a280f35b516330bb01eb60e21b8152fd5b9080929450813d831161031e575b6103098183610f4e565b8101031261031a575191388061029e565b8480fd5b503d6102ff565b82513d88823e3d90fd5b60449392519263dceaddb960e01b84528301526024820152fd5b5050516330bb01eb60e21b8152fd5b508015610270565b61038d9192506044949351958694638c071df960e01b86528501525180928160248601528585019061107a565b601f01601f19168101030190fd5b90503d8088833e6103ac8183610f4e565b81019085818303126104145780519067ffffffffffffffff8211610410570181601f820112156104145780516103e181610f70565b926103ee86519485610f4e565b8184528782840101116104105761040a9187808501910161107a565b38610237565b8880fd5b8780fd5b83513d89823e3d90fd5b505163d92e233d60e01b8152fd5b8580fd5b8380fd5b83346101dc5760203660031901126101dc57610452610ec4565b61045a6110be565b600280546001600160a01b0319166001600160a01b039290921691821790557f72880ed3e24593b48f7bc8df24445f8931052516319fd56bcd2fc7f339a20c258280a280f35b5050346104c957816003193601126104c95760015490516001600160a01b039091168152602090f35b5080fd5b5050346104c957816003193601126104c9576020906009549051908152f35b83346101dc57806003193601126101dc576105056110be565b600680546001600160a01b0319169055807fe6c09ffe4572dc9ceaa5ddde4ae41befa655d6fdfe8052077af0970f700e942e8180a280f35b5050346104c957816003193601126104c95760025490516001600160a01b039091168152602090f35b5050346104c957816003193601126104c957905490516001600160a01b039091168152602090f35b503461016b57602036600319011261016b576105a8610ec4565b6105b06110be565b6001600160a01b03169182156105fb575050600680546001600160a01b031916821790557fe6c09ffe4572dc9ceaa5ddde4ae41befa655d6fdfe8052077af0970f700e942e8280a280f35b5163d92e233d60e01b8152fd5b503461016b578260031936011261016b57600654336001600160a01b0391821614159081610694575b5061067e575060207f62e78cea01bee320cd4e420270b5ea74000d11b0c9f74754ebdbfc544b05a2589161066361109d565b6001805460ff60a01b1916600160a01b17905551338152a180f35b602491519063672585e160e01b82523390820152fd5b905083541633141538610631565b5091346101dc57816003193601126101dc57506106c5602092602435903561103a565b90519015158152f35b50903461016b578260031936011261016b57600154916001600160a01b039133838516036107395750506001600160a01b031991821660015582543392811683178455167f8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e08380a380f35b60249250519063118cdaa760e01b82523390820152fd5b83346101dc57806003193601126101dc576107696110be565b600180546001600160a01b03199081169091558154908116825581906001600160a01b03167f8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e08280a380f35b5050346104c957816003193601126104c95760209060ff60015460a01c1690519015158152f35b50903461016b578260031936011261016b576107f66110be565b6003546001600160a01b03161561083c5782600160ff1960085416176008557f19a6ff64549f9e9bc71155f26328da839cea798bca55b33fc263f09516b726248180a180f35b5163937df3b760e01b8152fd5b5050346104c957816003193601126104c95760065490516001600160a01b039091168152602090f35b50903461016b578060031936011261016b5761088c610ec4565b90610895610f0d565b9161089e6110be565b6001600160a01b03169283156108fd57507ffa648341f7c45a89a5ac85c79ba49a45167038f7e499f5c2d8fd43c124f30e4d91602091848652600583526108f3828288209060ff801983541691151516179055565b519015158152a280f35b905163d92e233d60e01b8152fd5b5050346104c957816003193601126104c95760209060ff6008541690519015158152f35b503461016b578260031936011261016b576109486110be565b6001549060ff8260a01c1615610990575060ff60a01b1916600155513381527f5db9ee0a495bf2e6ff9c91a7834c1ba4fdd244a5e8aa4e537bd38aeae4b073aa90602090a180f35b8251638dfc202b60e01b8152fd5b5050346104c957816003193601126104c95760035490516001600160a01b039091168152602090f35b50903461016b578260031936011261016b576109e16110be565b60ff60085416610a4c576002546001600160a01b031615610a3f57826bffffffffffffffffffffffff60a01b60035416600355806009557f8b1d6f58d51b1e18ff8436c2c8e1b6b30e9a0962da1796f52b61b89fde5c94408180a180f35b5163f644673960e01b8152fd5b51634f1a141960e11b8152fd5b503461016b578160031936011261016b57803567ffffffffffffffff811161043457610a889036908301610edf565b610a90610f0d565b92610a996110be565b8115610af6575091610ad06020927f7191ec45f5defa6d91ce5316d67fe30fb7cbf881a24cb9f7def55d36e6eb772f943691610f8c565b82815191012093848652600783526108f3828288209060ff801983541691151516179055565b8451636c49fafb60e11b8152fd5b503461016b57602036600319011261016b578160209360ff923581526007855220541690519015158152f35b503461016b5760a036600319011261016b57610b4a610ec4565b906024918235936044356084359067ffffffffffffffff9182811161041057610b769036908701610edf565b959096610b8161109d565b338a5260056020946005865260ff878d20541615610e74576064354211610e6457848c5283865260ff878d205416610e55576003546001600160a01b039a8d918c168d60608215610dd957508a908d82519e8f95869485946312c572c160e11b86528d8601528b85015281604485015260648401378581830160640152601f1990601f0116810103606401915afa908115610dcf578c998d92610d81575b5050809815610d7157805190600954808310610d5657509091888b1691908d5b848110610d0d575050505050506001915b895282528683892094600195600160ff198254161790557fa71b5f76229533792e1e3dfffd9a6568c4c779e0ca067676fab8c62f0afcca7d848987519386151585521692a3610c9d578680f35b93919080519480808701928188528651809452870195019388905b838210610cf65750505050505090807f030ce8d66df2cb644085534538c25fc07dac7ccb46836926c0a81e8dc92d7a19920390a23880808080808680f35b855181168752958201959482019490840190610cb8565b8251811015610d4457838d8a83851b860101511614610d2e57600101610c3f565b8951636194b50560e11b81528088018590528690fd5b634e487b7160e01b8f5260328752858ffd5b8560449186858c519363ed6ca6e960e01b8552840152820152fd5b865163d0e38d1760e01b81528490fd5b915098503d808d833e610d948183610f4e565b81018782820312610dcb578151998a15158b03610dc75787830151908111610dc757610dc09201610fc3565b3880610c1f565b8d80fd5b8c80fd5b87513d8e823e3d90fd5b9c965050509250505060ff60085416610e45578860025416918215610e3557610e11610e0b8b93610e1a933691610f8c565b8c61126a565b909291926112a6565b1603610e27578891610c50565b835163d0e38d1760e01b8152fd5b865163f644673960e01b81528490fd5b8551634f1a141960e11b81528390fd5b8651623f613760e71b81528490fd5b865163b67a771360e01b81528490fd5b865163541f3e5960e01b815233818601528390fd5b8490843461016b57602036600319011261016b5760209260ff91906001600160a01b03610eb4610ec4565b1681526005855220541615158152f35b600435906001600160a01b0382168203610eda57565b600080fd5b9181601f84011215610eda5782359167ffffffffffffffff8311610eda5760208381860195010111610eda57565b602435908115158203610eda57565b6040810190811067ffffffffffffffff821117610f3857604052565b634e487b7160e01b600052604160045260246000fd5b90601f8019910116810190811067ffffffffffffffff821117610f3857604052565b67ffffffffffffffff8111610f3857601f01601f191660200190565b929192610f9882610f70565b91610fa66040519384610f4e565b829481845281830111610eda578281602093846000960137010152565b81601f82011215610eda5780519160209167ffffffffffffffff8411610f38578360051b9060405194610ff885840187610f4e565b85528380860192820101928311610eda578301905b82821061101b575050505090565b81516001600160a01b0381168103610eda57815290830190830161100d565b9060ff60015460a01c1661107357421161106d57600052600460205260ff6040600020541661106857600190565b600090565b50600090565b5050600090565b60005b83811061108d5750506000910152565b818101518382015260200161107d565b60ff60015460a01c166110ac57565b60405163d93c066560e01b8152600490fd5b6000546001600160a01b031633036110d257565b60405163118cdaa760e01b8152336004820152602490fd5b3d15611115573d906110fb82610f70565b916111096040519384610f4e565b82523d6000602084013e565b606090565b600080916040516020810190639cf4364b60e01b82526004815261113d81610f1c565b51916001600160a01b03165afa6111526110ea565b90158015611173575b61106d57602081805181010312610eda576020015190565b50602081511061115b565b60018060a01b031690604051916020908184019363614decfb60e11b8552600481526111a981610f1c565b6000809581925190845afa6111bc6110ea565b908061125f575b61124857508380916040518481019063016d2c1360e31b8252600481526111e981610f1c565b51915afa906111f66110ea565b9115801561123d575b61123957815182019381838603126101dc57818301519067ffffffffffffffff82116101dc575081611235949501920101610fc3565b5190565b5050565b5060408251106111ff565b918093949150828051810103126101dc5750015190565b5082815110156111c3565b815191906041830361129b5761129492506020820151906060604084015193015160001a9061132b565b9192909190565b505060009160029190565b600481101561131557806112b8575050565b600181036112d25760405163f645eedf60e01b8152600490fd5b600281036112f35760405163fce698f760e01b815260048101839052602490fd5b6003146112fd5750565b602490604051906335e2f38360e21b82526004820152fd5b634e487b7160e01b600052602160045260246000fd5b91907f7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a084116113af57926020929160ff608095604051948552168484015260408301526060820152600092839182805260015afa156113a35780516001600160a01b0381161561139a57918190565b50809160019190565b604051903d90823e3d90fd5b5050506000916003919056fea2646970667358221220bd15af08658213440ecaa806b488d16a418aa143f800f679717b298953f28c9a64736f6c63430008190033";
const BYTECODE_SHA256 = "7f24ec434d6eb8590244f3a27ac7b086" + "9465b68f85da0506a456a20f54e1ea57";

const GATEWAY_ABI = [
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
  "function guardian() view returns (address)",
  "function trustedVerificationKey() view returns (address)",
  "function committeeVerifier() view returns (address)",
  "function minAttestersForCommittee() view returns (uint256)",
  "function legacyDisabled() view returns (bool)",
  "function paused() view returns (bool)",
  "function authorizedConsumers(address) view returns (bool)",
  "function approvedVerifierVersions(bytes32) view returns (bool)",
  "function setApprovedVerifierVersion(string version, bool approved)",
  "function setCommitteeVerifier(address newVerifier)",
  "function setAuthorizedConsumer(address consumer, bool authorized)",
  "function disableLegacyPath()",
];
const VERIFIER_ABI = [
  "function verifierVersion() view returns (string)",
  "function committeeSize() view returns (uint256)",
  "function quorumThreshold() view returns (uint256)",
  "function eligibleSnapshotLength() view returns (uint256)",
];

function fail(msg) {
  console.error("\n🛑 STOP: " + msg);
  process.exit(1);
}
function assert(cond, msg) {
  if (!cond) fail(msg);
}

function buildDeployData() {
  const actual = crypto.createHash("sha256").update(BYTECODE).digest("hex");
  assert(actual === BYTECODE_SHA256, `embedded bytecode hash mismatch: ${actual}`);
  const iface = new ethers.Interface([
    "constructor(address owner_, address guardian_, address trustedKey)",
  ]);
  const encodedArgs = iface.encodeDeploy([SUCCESSOR, SUCCESSOR, ethers.ZeroAddress]);
  const data = BYTECODE + encodedArgs.slice(2);
  return { data, sha256: crypto.createHash("sha256").update(data).digest("hex") };
}

function resolveKeyByAddress(keyDir, wanted) {
  let names;
  try {
    names = fs.readdirSync(keyDir);
  } catch (e) {
    fail(`cannot read key directory ${keyDir}: ${e.message}`);
  }
  const seen = [];
  for (const name of names) {
    const full = path.join(keyDir, name);
    let st;
    try {
      st = fs.statSync(full);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size > 65536) continue;
    let text;
    try {
      text = fs.readFileSync(full, "utf8");
    } catch {
      continue;
    }
    const m = text.match(/(?:0x)?[0-9a-fA-F]{64}/);
    if (!m) continue;
    const hex = m[0].startsWith("0x") ? m[0] : "0x" + m[0];
    let wallet;
    try {
      wallet = new ethers.Wallet(hex);
    } catch {
      continue;
    }
    seen.push(wallet.address);
    if (wallet.address.toLowerCase() === wanted.toLowerCase()) {
      return { wallet, file: name, seen };
    }
  }
  fail(
    `no key in ${keyDir} derives to ${wanted}. Addresses present: ${seen.join(", ") || "(none)"} — ` +
      `send this list back rather than renaming anything.`,
  );
}

function parseArgs() {
  const argv = process.argv.slice(2);
  let keyDir = "C:\\Users\\rickc\\ob-keys";
  let rpc = DEFAULT_RPC;
  let execute = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--execute") execute = true;
    else if (a === "--key-dir") keyDir = argv[++i] ?? keyDir;
    else if (a.startsWith("--key-dir=")) keyDir = a.slice("--key-dir=".length);
    else if (a === "--rpc") rpc = argv[++i] ?? rpc;
    else if (a.startsWith("--rpc=")) rpc = a.slice("--rpc=".length);
    else fail(`unknown argument ${a}`);
  }
  return { keyDir, rpc, execute };
}

async function readGateway(provider, address) {
  const c = new ethers.Contract(address, GATEWAY_ABI, provider);
  const [owner, pendingOwner, guardian, trustedKey, verifier, minAtt, legacyDisabled, paused, authReg, authKy] =
    await Promise.all([
      c.owner(),
      c.pendingOwner(),
      c.guardian(),
      c.trustedVerificationKey(),
      c.committeeVerifier(),
      c.minAttestersForCommittee(),
      c.legacyDisabled(),
      c.paused(),
      c.authorizedConsumers(OMNI_REGISTRATION),
      c.authorizedConsumers(OMNI_KYCTIERS),
    ]);
  const versionApproved = await c.approvedVerifierVersions(ethers.id(VERIFIER_VERSION));
  return {
    owner,
    pendingOwner,
    guardian,
    trustedKey,
    verifier,
    minAtt,
    legacyDisabled,
    paused,
    authReg,
    authKy,
    versionApproved,
  };
}

function assertConfigured(s) {
  assert(s.owner.toLowerCase() === SUCCESSOR.toLowerCase(), `owner is ${s.owner}, expected successor ${SUCCESSOR}`);
  assert(s.pendingOwner === ethers.ZeroAddress, `pendingOwner is ${s.pendingOwner}, expected zero`);
  assert(s.guardian.toLowerCase() === SUCCESSOR.toLowerCase(), `guardian is ${s.guardian}, expected successor`);
  assert(s.trustedKey === ethers.ZeroAddress, `trustedVerificationKey is ${s.trustedKey}, expected zero`);
  assert(s.verifier.toLowerCase() === VERIFIER.toLowerCase(), `committeeVerifier is ${s.verifier}, expected ${VERIFIER}`);
  assert(s.minAtt === MIN_ATTESTERS, `minAttestersForCommittee is ${s.minAtt}, expected ${MIN_ATTESTERS}`);
  assert(s.legacyDisabled === true, "legacyDisabled is not true");
  assert(s.paused === false, "gateway is paused");
  assert(s.authReg === true, "OmniRegistration is not an authorized consumer");
  assert(s.authKy === true, "OmniRegistrationKYCTiers is not an authorized consumer");
  assert(s.versionApproved === true, `verifier version ${VERIFIER_VERSION} is not approved`);
}

async function main() {
  const { keyDir, rpc, execute } = parseArgs();
  const provider = new ethers.JsonRpcProvider(rpc, CHAIN_ID, { staticNetwork: true });
  const net = await provider.getNetwork();
  assert(net.chainId === BigInt(CHAIN_ID), `RPC is chain ${net.chainId}, expected ${CHAIN_ID}`);

  const oldState = await readGateway(provider, OLD_GATEWAY);
  const oldReg = await new ethers.Contract(
    OMNI_REGISTRATION,
    ["function attestationGateway() view returns (address)"],
    provider,
  ).attestationGateway();
  const oldKy = await new ethers.Contract(
    OMNI_KYCTIERS,
    ["function attestationGateway() view returns (address)"],
    provider,
  ).attestationGateway();
  const verifier = new ethers.Contract(VERIFIER, VERIFIER_ABI, provider);
  const [verifierVersion, committeeSize, quorum, poolSize] = await Promise.all([
    verifier.verifierVersion(),
    verifier.committeeSize(),
    verifier.quorumThreshold(),
    verifier.eligibleSnapshotLength(),
  ]);
  assert(verifierVersion === VERIFIER_VERSION, `verifier version is ${verifierVersion}, expected ${VERIFIER_VERSION}`);
  assert(quorum === MIN_ATTESTERS, `verifier quorum is ${quorum}, expected ${MIN_ATTESTERS}`);
  assert(poolSize >= committeeSize, `verifier pool ${poolSize} < committeeSize ${committeeSize}`);

  const { data, sha256 } = buildDeployData();
  const nonce = await provider.getTransactionCount(SUCCESSOR, "pending");
  const predicted = ethers.getCreateAddress({ from: SUCCESSOR, nonce });
  const iface = new ethers.Interface(GATEWAY_ABI);
  const setup = [
    ["setApprovedVerifierVersion", [VERIFIER_VERSION, true]],
    ["setCommitteeVerifier", [VERIFIER]],
    ["setAuthorizedConsumer", [OMNI_REGISTRATION, true]],
    ["setAuthorizedConsumer", [OMNI_KYCTIERS, true]],
    ["disableLegacyPath", []],
  ];

  console.log(`OmniCoin L1 (${CHAIN_ID}) block ${await provider.getBlockNumber()}`);
  console.log(`old gateway              : ${OLD_GATEWAY}`);
  console.log(`  owner=${oldState.owner} pendingOwner=${oldState.pendingOwner}`);
  console.log(`  verifier=${oldState.verifier} legacyDisabled=${oldState.legacyDisabled} minAttesters=${oldState.minAtt}`);
  console.log(`OmniRegistration gateway : ${oldReg}`);
  console.log(`OmniRegistrationKYCTiers : ${oldKy}`);
  console.log(`verifier ${VERIFIER}: ${verifierVersion} ${quorum}-of-pool(${poolSize}), committeeSize=${committeeSize}`);
  console.log(`new gateway owner/guardian: ${SUCCESSOR}`);
  console.log(`successor nonce (pending) : ${nonce}`);
  console.log(`predicted new gateway     : ${predicted}`);
  console.log(`deploy data bytes/sha256  : ${(data.length - 2) / 2} / ${sha256}`);
  console.log("setup calls:");
  for (const [fn, args] of setup) {
    console.log(`  ${fn}(${args.map((a) => (typeof a === "string" ? a : String(a))).join(", ")}) -> ${iface.encodeFunctionData(fn, args)}`);
  }

  if (!execute) {
    console.log(
      "\nDRY RUN — nothing sent. Run with --execute on the machine holding the successor key. " +
        "After deployment, run the governance proposal script with --gateway " +
        predicted,
    );
    return;
  }

  const { wallet, file } = resolveKeyByAddress(keyDir, SUCCESSOR);
  const signer = wallet.connect(provider);
  console.log(`\nsigning with key file ${file} (derived ${signer.address})`);
  const overrides = { maxFeePerGas: MAX_FEE_PER_GAS, maxPriorityFeePerGas: 0n };

  const txs = [];
  const deployTx = await signer.sendTransaction({ data, ...overrides });
  console.log(`deploy sent ${deployTx.hash} — waiting…`);
  const deployReceipt = await deployTx.wait();
  assert(deployReceipt.status === 1, `deploy failed (status ${deployReceipt.status})`);
  const gatewayAddress = deployReceipt.contractAddress;
  assert(
    gatewayAddress.toLowerCase() === predicted.toLowerCase(),
    `deployed ${gatewayAddress} differs from predicted ${predicted}`,
  );
  txs.push({ step: "deploy", hash: deployTx.hash, block: deployReceipt.blockNumber, gasUsed: String(deployReceipt.gasUsed) });
  console.log(`NEW GATEWAY: ${gatewayAddress}`);

  const gw = new ethers.Contract(gatewayAddress, GATEWAY_ABI, signer);
  for (const [fn, args] of setup) {
    const tx = await gw[fn](...args, overrides);
    console.log(`${fn} sent ${tx.hash} — waiting…`);
    const receipt = await tx.wait();
    assert(receipt.status === 1, `${fn} failed (status ${receipt.status})`);
    txs.push({ step: fn, hash: tx.hash, block: receipt.blockNumber, gasUsed: String(receipt.gasUsed) });
  }

  const state = await readGateway(provider, gatewayAddress);
  assertConfigured(state);
  console.log("\nverified new gateway:");
  console.log(JSON.stringify(state, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  console.log("\ntransactions:");
  for (const t of txs) console.log(`  ${t.step.padEnd(28)} ${t.hash} block=${t.block} gas=${t.gasUsed}`);
  console.log(`\nNext (governance-only, routine selector, ~10 days of voting + 48h timelock):`);
  console.log(`  node scripts/governance/proposal-attestation-gateway.mjs --gateway ${gatewayAddress} --execute`);
}

main().catch((err) => {
  console.error("\n" + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
