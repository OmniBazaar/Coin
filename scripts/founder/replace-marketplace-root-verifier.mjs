#!/usr/bin/env node
/**
 * Point MarketplaceRootRegistry at a verifier bound to the LIVE Bootstrap
 * registry.
 *
 * The registry currently verifies liveness anchors with the legacy
 * RandomCommitteeVerifier `0x53db1463…`, whose immutable `bootstrap` is
 * `0x6B96a836...` (Bootstrap_Old_RedTeamCampaign, abandoned). It works today only
 * because every current gateway is registered in BOTH registries. The moment
 * anyone onboards by registering once, their anchors stop verifying.
 *
 * Two steps, both founder-run from `C:\Users\rickc\ob-keys`:
 *
 *   1. Deploy a byte-identical RandomCommitteeVerifier whose bootstrap is the
 *      LIVE registry `0xB7317dF9…`, owned by the successor, and refresh its
 *      eligible snapshot. No governance is needed to deploy or refresh;
 *      `refreshEligibleSet()` is permissionless.
 *   2. Propose `MarketplaceRootRegistry.setVerifier(newVerifier)` from the
 *      treasury account. `setVerifier` is a ROUTINE selector (measured), so the
 *      clock is 48 h delay + 7 days voting + 48 h timelock ≈ 11 days.
 *
 * Keys are selected by DERIVED ADDRESS, never by file name: the folder's names
 * are inverted (deployer.pk holds the successor). The script refuses to deploy
 * with any key that is not the successor, and refuses to propose with any key
 * that is not the treasury.
 *
 * Usage (dry run is the default; nothing broadcasts without --execute):
 *
 *   node replace-marketplace-root-verifier.mjs
 *   node replace-marketplace-root-verifier.mjs --deploy --execute
 *   node replace-marketplace-root-verifier.mjs --propose --verifier 0xNEW --execute
 *   node replace-marketplace-root-verifier.mjs --status --verifier 0xNEW
 *
 * Optional: --key-dir <dir> (default C:\Users\rickc\ob-keys),
 *           --rpc <url> (default https://rpc.omnicoin.net).
 *
 * @module Coin/scripts/founder/replace-marketplace-root-verifier
 */
"use strict";

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { ethers } from "ethers";

const RPC = "https://rpc.omnicoin.net";
const REGISTRY = "0x85d9D4Df11aD55FAF2DA7c4bd8D2B74625520d5A";
const OLD_VERIFIER = "0x53db1463d004c264278E618aBC486c6eA897B63c";
const LIVE_BOOTSTRAP = "0xB7317dF915464eD08b287843b67cD750966e79F8";
const OMNI_CORE = "0xa7680b25C0483E6d9E8AdD01e3FeEE33ABD43ce6";
const OMNI_REGISTRATION = "0x2B05cbA7740EE483f6151Fa40CF5D48C45A1AD88";
const GOVERNOR = "0xa812904860c615FeCE377F17F87670EcA0E0899c";
const SUCCESSOR = "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e";
const TREASURY = "0x5169ce023c76f516710395BDad053d935C054aa2";

// Live parameters read from the current verifier on 2026-12-05.
const COMMITTEE_SIZE = 5n;
const QUORUM_M = 4n;
const MIN_KYC_TIER = 3n;
const MIN_STAKE = 10n ** 24n;

// Creation bytecode of RandomCommitteeVerifier, embedded so this file runs
// from C:\\Users\\rickc\\ob-keys with no repository checkout and no second
// download. Checked against its SHA-256 before use; a mismatch aborts rather
// than deploying different code.
const VERIFIER_BYTECODE_HASH = "3836ac68cf87fdd57d6ed4f7c299ce5e76debad52bd7ed74d5cf2ac5e03ac9dc";
const VERIFIER_BYTECODE = "0x60e03461028557601f611d0838819003918201601f191683019291906001600160401b0384118385101761028a578161010092849260409687528339810103126102855761004c816102a0565b90610059602082016102a0565b916100658483016102a0565b90610072606084016102a0565b9060808401519160a08501519360e060c08701519601519660018060a01b03809416801561026d57600180546001600160a01b031990811690915560008054918216831781558b51939092879283167f8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e08580a3600160ff196006541617600655169182158015610263575b8015610259575b61024a5750600386108015610240575b610228576003870287810460031488151715610214578660011b91878304600214881517156102005750106101e3578486116101c657600387106101ae57608052821660a0521660c05260025560035560045560055551611a5390816102b582396080518181816102e801528181610895015261155f015260a05181818161045f015261161e015260c0518181816106ad01526115c00152f35b88516328ab7de760e21b815260048101889052602490fd5b604486868b5191632900250160e01b835260048301526024820152fd5b604486868b51916309b2b30360e31b835260048301526024820152fd5b634e487b7160e01b81526011600452602490fd5b634e487b7160e01b82526011600452602482fd5b89516301491b3b60e61b815260048101879052602490fd5b50601f8611610114565b63d92e233d60e01b8152600490fd5b5085851615610104565b50858416156100fd565b8951631e4fbdf760e01b815260006004820152602490fd5b600080fd5b634e487b7160e01b600052604160045260246000fd5b51906001600160a01b03821682036102855756fe608060408181526004908136101561001657600080fd5b600092833560e01c90816307e3b4f914610cbf575080630b69609814610c2a578063258ae58214610bf35780632db9519b14610854578063375b3c0a146108355780633c766863146108045780633cb81541146107c957806344bfc8ce14610798578063540bc5ea1461077c5780635ad0d2d11461075f5780635d02d04814610741578063715018a6146106dc5780637189fb381461069857806379ba5097146106175780637b7a91dd1461042b5780637f10792d146105fb5780638da5cb5b146105d35780639cf4364b146105b4578063a3f966a9146104fd578063a5375708146104ad578063ae7f94531461048e578063bb948821146103c3578063be20bee51461044a578063c171604e1461042b578063c29bd9f61461040c578063c54039a4146103f1578063e30c3978146103c8578063f03a4898146103c3578063f2fde38b14610358578063facd743b1461031b578063fb969b0a146102d35763fcd9da441461018457600080fd5b346102cf5760803660031901126102cf57813591602491823560443592606435946101ad6118d2565b6003871080156102c5575b6102b057600383028381046003148415171561029e578760011b908882046002148915171561028c571061027257868311610258576003851061024357509183918694608096947fbca959adb5aa52aaea5a17838313a61bebf160bf6064e31593c79c8432c79fea98600255826003555583600555815194855260208501528301526060820152a180f35b83516328ab7de760e21b815291820185905290fd5b8691926044945193632900250160e01b8552840152820152fd5b86919260449451936309b2b30360e31b8552840152820152fd5b634e487b7160e01b8a5260118452828afd5b50634e487b7160e01b88526011825287fd5b83516301491b3b60e61b815291820187905290fd5b50601f87116101b8565b8280fd5b838234610317578160031936011261031757517f00000000000000000000000000000000000000000000000000000000000000006001600160a01b03168152602090f35b5080fd5b5090346102cf5760203660031901126102cf5735916001600160a01b0383168303610355575061034c602092611121565b90519015158152f35b80fd5b50503461031757602036600319011261031757356001600160a01b03818116918290036102cf576103876118d2565b600180546001600160a01b031916831790558254167f38d16b8cac22d99fc7c124b9cd0de2d3fa1faef420bfe791d8c362d765e227008380a380f35b610d6f565b83823461031757816003193601126103175760015490516001600160a01b039091168152602090f35b83823461031757816003193601126103175760209051818152f35b8382346103175781600319360112610317576020906007549051908152f35b8382346103175781600319360112610317576020906003549051908152f35b838234610317578160031936011261031757517f00000000000000000000000000000000000000000000000000000000000000006001600160a01b03168152602090f35b8382346103175781600319360112610317576020906008549051908152f35b83823461031757816003193601126103175760207fda8760ef87a8550e6b10b20d398ac51dcd8668b3c8f20cd514bc5d713de22303916104eb6118d2565b60ff196006541660065551438152a180f35b5090346102cf57826003193601126102cf578151908282019082821067ffffffffffffffff8311176105a157508252601981526020907f72616e646f6d2d636f6d6d69747465652d65636473612d7632000000000000006020820152825193849260208452825192836020860152825b84811061058b57505050828201840152601f01601f19168101030190f35b818101830151888201880152879550820161056d565b634e487b7160e01b855260419052602484fd5b8382346103175781600319360112610317576020906002549051908152f35b838234610317578160031936011261031757905490516001600160a01b039091168152602090f35b83823461031757816003193601126103175760209051601f8152f35b50346102cf57826003193601126102cf57600154916001600160a01b039133838516036106815750506001600160a01b031991821660015582543392811683178455167f8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e08380a380f35b60249250519063118cdaa760e01b82523390820152fd5b838234610317578160031936011261031757517f00000000000000000000000000000000000000000000000000000000000000006001600160a01b03168152602090f35b83346103555780600319360112610355576106f56118d2565b600180546001600160a01b03199081169091558154908116825581906001600160a01b03167f8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e08280a380f35b5090346102cf57826003193601126102cf5760209250549051908152f35b838234610317578160031936011261031757602090516101008152f35b8382346103175781600319360112610317576020905160418152f35b50823461035557506107b26107ac36610d1d565b9161104a565b825191151582526001600160a01b03166020820152f35b508234610355578160031936011261035557506107ed610800926024359035611012565b9051918291602083526020830190610ce0565b0390f35b5090346102cf5760203660031901126102cf5735916001600160a01b0383168303610355575061034c60209261152e565b8382346103175781600319360112610317576020906005549051908152f35b5082903461031757816003193601126103175780516304ed57a360e21b8152808401839052610100602480830191909152936001600160a01b0384836044817f000000000000000000000000000000000000000000000000000000000000000085165afa928315610be9578593610b43575b508251956108d387610e36565b968694875b828110610b02575050506108eb84610e36565b96865b858110610ae157505086516001905b808210610a405750506007918254875b818110610a135750508254878455806109d2575b50865b85811061096257877f70b9b83f356a5009553097a1aac3b723290922cb37a924f3a03cb6d7a9ef9f008888436008558151908152436020820152a180f35b8161096d828b610fb1565b51168454680100000000000000008110156109c05790610994826001809594018855610fdb565b81549060031b908684831b921b1916179055895260096020528789208260ff1982541617905501610924565b634e487b7160e01b8a5260418752848afd5b8388527fa66cc928b5edb82af9bd49922954155ab7b0942694bea4ce44661d9a8736c688908101905b818110610a085750610921565b8881556001016109fb565b8083610a20600193610fdb565b90549060031b1c168a526009602052888a2060ff1981541690550161090d565b909193979692949585610a53848a610fb1565b511696835b80151580610ac0575b15610aa257600019810190808211610a9057610a8a89610a81848e610fb1565b5116918c610fb1565b52610a58565b634e487b7160e01b875260118c528787fd5b97610ab8600193999b97959298969a9b8c610fb1565b5201906108fd565b506000198101818111610a905788610ad98b928d610fb1565b511611610a61565b8084610aef60019385610fb1565b5116610afb828c610fb1565b52016108ee565b84610b0d8284610fb1565b51168a610b198261152e565b610b28575b50506001016108d8565b976001929891610b39828594610fb1565b520196908a610b1e565b9092503d8086833e610b558183610dd9565b8101906020908181840312610be15780519067ffffffffffffffff8211610be557019180601f84011215610be1578251610b8e81610e1e565b93610b9b88519586610dd9565b818552838086019260051b820101928311610bdd578301905b828210610bc6575050505091866108c6565b838091610bd284610f9d565b815201910190610bb4565b8880fd5b8680fd5b8780fd5b84513d87823e3d90fd5b5082346103555750610800610c10610c0a36610d1d565b91610e68565b839291925193849315158452806020850152830190610ce0565b5082346103555780600319360112610355578151918291600754808552602080950194600783527fa66cc928b5edb82af9bd49922954155ab7b0942694bea4ce44661d9a8736c68892905b828210610c9f576108008686610c8d828b0383610dd9565b51918291602083526020830190610ce0565b83546001600160a01b031687529586019560019384019390910190610c75565b84903461031757816003193601126103175760209060ff6006541615158152f35b90815180825260208080930193019160005b828110610d00575050505090565b83516001600160a01b031685529381019392810192600101610cf2565b6040600319820112610d6a576004359160243567ffffffffffffffff92838211610d6a5780602383011215610d6a578160040135938411610d6a5760248483010111610d6a576024019190565b600080fd5b34610d6a576000366003190112610d6a57602060405160038152f35b6020810190811067ffffffffffffffff821117610da757604052565b634e487b7160e01b600052604160045260246000fd5b6060810190811067ffffffffffffffff821117610da757604052565b90601f8019910116810190811067ffffffffffffffff821117610da757604052565b91908201809211610e0857565b634e487b7160e01b600052601160045260246000fd5b67ffffffffffffffff8111610da75760051b60200190565b90610e4082610e1e565b610e4d6040519182610dd9565b8281528092610e5e601f1991610e1e565b0190602036910137565b9160618110610f8d57601f198101818111610e085760418106610f7c57604190049160025460035484108015610f73575b610f6157813590610eaa828761114a565b908115610f4d57610eba916111b5565b90815115610f3a5784848484610eef9460405160208101918c8352604082015260408152610ee781610dbd565b5190206113b2565b9080610f2f57505060ff60065416610f2257505050505060405190610f1382610d8b565b60008252600036813760009190565b610f2b946113b2565b9091565b969095509350505050565b50505050505060405190610f1382610d8b565b5050505050505060405190610f1382610d8b565b505050505060405190610f1382610d8b565b50808411610e99565b5050505060405190610f1382610d8b565b50505060405190610f1382610d8b565b51906001600160a01b0382168203610d6a57565b8051821015610fc55760209160051b010190565b634e487b7160e01b600052603260045260246000fd5b600754811015610fc55760076000527fa66cc928b5edb82af9bd49922954155ab7b0942694bea4ce44661d9a8736c6880190600090565b9061101c9161114a565b80156110315760025461102e916111b5565b90565b5060405161103e81610d8b565b60008152600036813790565b929192604184036111155761105e90611853565b67ffffffffffffffff8411610da75760405190611085601f8601601f191660200183610dd9565b8482523685840111610d6a57846020956110ab9487850137600095869184010152611896565b50600481949294101561110157158015906110f0575b6110ea576001600160a01b03831681526009602052604081205460ff16156110ea575060019190565b91508190565b506001600160a01b038316156110c1565b634e487b7160e01b82526021600452602482fd5b50509050600090600090565b6001600160a01b0316801561114457600052600960205260ff6040600020541690565b50600090565b81156111ae5781409182156111a6576000198101908111610e0857409081156111a657604051916020830193845260408301526060820152606081526080810181811067ffffffffffffffff821117610da75760405251902090565b505050600090565b5050600090565b9060075481811080156113aa575b61139b576111d081610e36565b9260005b828110611370575060005b8381106112dd575050506111f281610e36565b9160005b8281106112b557505060019060015b8181106112125750505090565b82906001600160a01b0382816112288489610fb1565b51169183915b611245575b5061123e9087610fb1565b5201611205565b9091929382151580611292575b1561128957506000198201828111610e0857869261127d83611274848c610fb1565b5116918a610fb1565b5291939291908461122e565b93929190611233565b50506000198201828111610e085783826112ad89938b610fb1565b511611611252565b6001906001600160a01b036112ca8285610fb1565b51166112d68287610fb1565b52016111f6565b604080516020810191848352838183015281526112f981610dbd565b5190209080840391848311610e085781851461135a5760019261131d910682610dfb565b828060a01b039061134882611332838b610fb1565b51169261133f858b610fb1565b51169189610fb1565b526113538288610fb1565b52016111df565b634e487b7160e01b600052601260045260246000fd5b8061137c600192610fdb565b838060a01b0391549060031b1c166113948288610fb1565b52016111d4565b50505060405161103e81610d8b565b5080156111c3565b6113c190959493919295611853565b906113cb84610e36565b95600092835b8685106113e5575050505050505060019190565b60419081860291868304811487151715610e085760209083820193848311610e0857606194858201809111610e08578810610d6a5786016040948551926080840184811067ffffffffffffffff8211176114fe5787528084523682840111610d6a578461145d95600094019085013782015284611896565b506004939193808210156114e95750158015906114d8575b6114c2576001600160a01b0383811692168211156114c25761149783896118fe565b156114c2576114a58361152e565b156114c25750906001916114b9878c610fb1565b529401936113d1565b98995050505050505050505190610f1382610d8b565b506001600160a01b03831615611475565b602190634e487b7160e01b6000525260246000fd5b50634e487b7160e01b60005260045260246000fd5b51908115158203610d6a57565b519060ff82168203610d6a57565b6001600160a01b0390811680156111ae5760408051639407af1f60e01b8152600480820184905293919081816024817f000000000000000000000000000000000000000000000000000000000000000087165afa90811561184857600090600092611804575b50159081156117f7575b506117ee578051633939883160e11b81528481018490529261010080856024817f000000000000000000000000000000000000000000000000000000000000000088165afa9485156117e357600095611719575b505060ff60a0809501511685541161170f57839060248351809581936303d3b32360e51b8352898301527f0000000000000000000000000000000000000000000000000000000000000000165afa93841561170457600094611670575b5050505060808101511561114457516005541161166b57600190565b600090565b909192938484813d83116116fd575b6116898183610dd9565b810103126103555782519485019185831067ffffffffffffffff8411176116ea57505091816116dc9360809352815185526020820151602086015280820151908501526060810151606085015201611513565b60808201523880808061164f565b634e487b7160e01b825260419052602490fd5b503d61167f565b50513d6000823e3d90fd5b5050505050600090565b9091948282813d83116117dc575b6117318183610dd9565b810103126103555783519283019083821067ffffffffffffffff8311176117c957506117bc9160e09185528051845261176c60208201610f9d565b602085015261177c858201610f9d565b8585015260608101516060850152608081015160808501526117a060a08201611520565b60a08501526117b160c08201611513565b60c085015201611513565b60e08201529238806115f2565b634e487b7160e01b815260418852602490fd5b503d611727565b83513d6000823e3d90fd5b50505050600090565b60ff91501615153861159e565b809250838092503d8311611841575b61181d8183610dd9565b81010312610d6a5761183a602061183383611513565b9201611520565b9038611594565b503d611813565b82513d6000823e3d90fd5b60405160208101917f19457468657265756d205369676e6564204d6573736167653a0a3332000000008352603c820152603c815261189081610dbd565b51902090565b81519190604183036118c7576118c092506020820151906060604084015193015160001a9061198d565b9192909190565b505060009160029190565b6000546001600160a01b031633036118e657565b60405163118cdaa760e01b8152336004820152602490fd5b919060008351905b8181106119165750600093505050565b6119208282610dfb565b600190811c916001600160a01b0380611939858a610fb1565b51169080871680921461198257611950858a610fb1565b51161015611979575081018091111561190657634e487b7160e01b600052601160045260246000fd5b92505090611906565b509196505050505050565b91907f7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a08411611a1157926020929160ff608095604051948552168484015260408301526060820152600092839182805260015afa15611a055780516001600160a01b038116156119fc57918190565b50809160019190565b604051903d90823e3d90fd5b5050506000916003919056fea26469706673582212204cf5368e81fba844e735d89100c5bb85484cae9cfd1259119c4e3503133b12f564736f6c63430008190033";
const VERIFIER_DEPLOY_ABI = [
  "constructor(address owner_,address bootstrap_,address omniCore_,address omniRegistration_,uint256 initialCommitteeSize,uint256 initialQuorumM,uint256 initialMinKycTier,uint256 initialMinStake)",
];

const REGISTRY_ABI = [
  "function admin() view returns (address)",
  "function verifier() view returns (address)",
  "function setVerifier(address)",
];
const VERIFIER_ABI = [
  "function bootstrap() view returns (address)",
  "function owner() view returns (address)",
  "function committeeSize() view returns (uint256)",
  "function quorumThreshold() view returns (uint256)",
  "function refreshEligibleSet()",
  "function eligibleSnapshotLength() view returns (uint256)",
  "function eligibleSnapshot(uint256) view returns (address)",
  "function isEligibleNow(address) view returns (bool)",
];
const BOOTSTRAP_ABI = ["function getActiveNodes(uint8,uint256) view returns (address[])"];
const GOVERNOR_ABI = [
  "function propose(uint8 proposalType,address[] targets,uint256[] values,bytes[] calldatas,string description) returns (uint256)",
  "function state(uint256) view returns (uint8)",
  "function getVotingPowerAt(address,uint256) view returns (uint256)",
  "function proposalThreshold() view returns (uint256)",
  // `indexed` matters: this governor indexes the id, and a fragment that omits it
  // makes ethers expect the id in `data` instead of `topics`, so parsing the real
  // log throws "data out-of-bounds". That is what produced "propose confirmed but
  // no ProposalCreated event was found" on 2026-12-07 even though proposal 24 had
  // been created (measured from chain: the event's id sits in topics[1]).
  "event ProposalCreated(uint256 indexed proposalId,address indexed proposer,uint8 indexed proposalType,uint256 voteStart)",
];
const STATE = [
  "Pending", "Active", "Defeated", "Succeeded",
  "Queued", "Executed", "Cancelled", "Expired",
];

function parseArgs(argv) {
  const out = { execute: false, deploy: false, propose: false, status: false };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === "--execute") out.execute = true;
    else if (t === "--deploy") out.deploy = true;
    else if (t === "--propose") out.propose = true;
    else if (t === "--status") out.status = true;
    else if (t === "--key-dir") out.keyDir = argv[++i];
    else if (t === "--rpc") out.rpc = argv[++i];
    else if (t === "--verifier") out.verifier = argv[++i];
  }
  out.keyDir = out.keyDir || "C:\\Users\\rickc\\ob-keys";
  out.rpc = out.rpc || RPC;
  return out;
}

/** Read every plausible key file in a directory and index it by address. */
function keysByAddress(dir, provider) {
  const found = new Map();
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    let text;
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size > 4096) continue;
      text = fs.readFileSync(file, "utf8").trim();
    } catch {
      continue;
    }
    const m = text.match(/(?:0x)?([0-9a-fA-F]{64})/);
    if (!m) continue;
    try {
      // The provider is attached BEFORE anything signs. Without it every send
      // fails with "missing provider (operation=sendTransaction)", a failure a
      // dry run cannot surface because a dry run returns before sending.
      const wallet = new ethers.Wallet(`0x${m[1]}`, provider);
      found.set(wallet.address.toLowerCase(), { wallet, file });
    } catch {
      /* not a key */
    }
  }
  return found;
}

function signerFor(dir, expected, role, provider) {
  const keys = keysByAddress(dir, provider);
  const hit = keys.get(expected.toLowerCase());
  if (!hit) {
    throw new Error(
      `No key in ${dir} derives ${role} ${expected}. ` +
        `Found ${keys.size} key(s): ${[...keys.keys()].join(", ") || "none"}. ` +
        `Do not rename files to make this pass — the name proves nothing.`,
    );
  }
  // A NonceManager is required, not cosmetic. A deploy followed immediately by
  // a second transaction re-used nonce 0: the provider answers
  // eth_getTransactionCount from a short-lived cache, so the refresh call could
  // not see the deploy it had just mined (reproduced on an anvil fork of chain
  // 88008, 2026-12-07). The manager tracks the account's nonce itself.
  return {
    ...hit,
    wallet: new ethers.NonceManager(hit.wallet),
    address: hit.wallet.address,
  };
}

function artifact() {
  const actual = createHash("sha256")
    .update(Buffer.from(VERIFIER_BYTECODE.slice(2), "hex"))
    .digest("hex");
  if (actual !== VERIFIER_BYTECODE_HASH) {
    throw new Error(
      `Embedded verifier bytecode hash ${actual} does not match ${VERIFIER_BYTECODE_HASH}`,
    );
  }
  return { abi: VERIFIER_DEPLOY_ABI, bytecode: VERIFIER_BYTECODE };
}

async function explainCurrent(provider) {
  const registry = new ethers.Contract(REGISTRY, REGISTRY_ABI, provider);
  const [admin, verifier] = await Promise.all([
    registry.admin(),
    registry.verifier(),
  ]);
  const v = new ethers.Contract(verifier, VERIFIER_ABI, provider);
  const bootstrap = await v.bootstrap().catch(() => "(no bootstrap())");
  console.log(`Registry admin:   ${admin}`);
  console.log(`Registry verifier: ${verifier}`);
  console.log(`Verifier bootstrap: ${bootstrap}`);
  console.log(
    `Bootstrap is live: ${bootstrap.toLowerCase() === LIVE_BOOTSTRAP.toLowerCase()}`,
  );
  return { admin, verifier };
}

async function deploy(provider, keyDir, execute) {
  const { wallet, file, address } = signerFor(keyDir, SUCCESSOR, "successor", provider);
  console.log(`\nDeployer: successor ${address} (${path.basename(file)})`);
  console.log(`  nonce ${await provider.getTransactionCount(address)}`);
  console.log(`  balance ${ethers.formatEther(await provider.getBalance(address))} native`);

  const art = artifact();
  const factory = new ethers.ContractFactory(art.abi, art.bytecode, wallet);
  const predicted = ethers.getCreateAddress({
    from: address,
    nonce: await provider.getTransactionCount(address),
  });
  console.log(`  predicted verifier: ${predicted}`);
  const args = [
    SUCCESSOR,
    LIVE_BOOTSTRAP,
    OMNI_CORE,
    OMNI_REGISTRATION,
    COMMITTEE_SIZE,
    QUORUM_M,
    MIN_KYC_TIER,
    MIN_STAKE,
  ];

  if (!execute) {
    console.log("  DRY RUN — constructor not sent. Re-run with --deploy --execute.");
    return undefined;
  }

  const contract = await factory.deploy(...args);
  console.log(`  deploy tx ${contract.deploymentTransaction().hash}`);
  const receipt = await contract.deploymentTransaction().wait();
  const deployed = await contract.getAddress();
  console.log(`  deployed ${deployed} in block ${receipt.blockNumber} (gas ${receipt.gasUsed})`);
  if (deployed.toLowerCase() !== predicted.toLowerCase()) {
    throw new Error(`Predicted ${predicted} but deployed ${deployed}`);
  }

  const v = new ethers.Contract(deployed, VERIFIER_ABI, wallet);
  const refreshTx = await v.refreshEligibleSet({ gasLimit: 1_000_000n, maxFeePerGas: 100n, maxPriorityFeePerGas: 0n });
  console.log(`  refreshEligibleSet tx ${refreshTx.hash}`);
  await refreshTx.wait();

  const [n, bootstrap, owner, size, quorum] = await Promise.all([
    v.eligibleSnapshotLength(),
    v.bootstrap(),
    v.owner(),
    v.committeeSize(),
    v.quorumThreshold(),
  ]);
  console.log(`  read back: bootstrap ${bootstrap}, owner ${owner}, N ${size}, M ${quorum}, snapshot ${n}`);
  if (bootstrap.toLowerCase() !== LIVE_BOOTSTRAP.toLowerCase()) throw new Error("bootstrap mismatch");
  if (owner.toLowerCase() !== SUCCESSOR.toLowerCase()) throw new Error("owner mismatch");
  if (n === 0n) throw new Error("eligible snapshot is empty");

  const active = await new ethers.Contract(LIVE_BOOTSTRAP, BOOTSTRAP_ABI, provider).getActiveNodes(0, 20);
  for (const address of active) {
    if (!(await v.isEligibleNow(address))) {
      throw new Error(`live gateway ${address} is not eligible in the new verifier`);
    }
  }
  console.log(`  all ${active.length} live gateways are eligible.`);
  console.log(
    `  next: node .\\replace-marketplace-root-verifier.mjs --propose --verifier ${deployed} --execute`,
  );
  return deployed;
}

async function propose(provider, keyDir, verifier, execute) {
  const { wallet, file, address } = signerFor(keyDir, TREASURY, "treasury", provider);
  const governor = new ethers.Contract(GOVERNOR, GOVERNOR_ABI, wallet);
  const calldata = new ethers.Interface(REGISTRY_ABI).encodeFunctionData(
    "setVerifier",
    [verifier],
  );
  const description =
    "Marketplace-root verifier: follow the live Bootstrap registry\n\n" +
    `Point MarketplaceRootRegistry (${REGISTRY}) at ${verifier}, a verifier whose ` +
    `immutable bootstrap is the live registry ${LIVE_BOOTSTRAP}. The current ` +
    `verifier ${OLD_VERIFIER} reads the abandoned registry 0x6B96a836..., so a node ` +
    "that registers once cannot have its anchors verified. Parameters are 5/4/3/" +
    "1e24 and the owner is the successor; this changes no root, parameter or ad" +
    "ministrative power, only which registry the committee is read from.";

  console.log(`\nProposer: treasury ${address} (${path.basename(file)})`);
  console.log(`  target ${REGISTRY}`);
  console.log(`  calldata ${calldata}`);
  console.log(`  selector setVerifier = ${calldata.slice(0, 10)} (routine)`);
  const block = await provider.getBlockNumber();
  const [power, threshold] = await Promise.all([
    governor.getVotingPowerAt(address, block - 1),
    governor.proposalThreshold(),
  ]);
  console.log(`  voting power ${ethers.formatEther(power)} (threshold ${ethers.formatEther(threshold)})`);
  if (power < threshold) {
    throw new Error("This account cannot propose: voting power is below the threshold.");
  }

  if (!execute) {
    console.log("  DRY RUN — proposal not sent. Re-run with --propose --execute.");
    return undefined;
  }

  const tx = await governor.propose(0, [REGISTRY], [0], [calldata], description, {
    gasLimit: 5_000_000n,
    maxFeePerGas: 100n,
    maxPriorityFeePerGas: 0n,
  });
  console.log(`  propose tx ${tx.hash}`);
  const receipt = await tx.wait();
  // Read the id from the event rather than a counter: the event is the
  // governor's own record of what it created.
  let proposalId;
  const PROPOSAL_CREATED = ethers.id(
    "ProposalCreated(uint256,address,uint8,uint256)",
  );
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== GOVERNOR.toLowerCase()) continue;
    try {
      const parsed = governor.interface.parseLog(log);
      if (parsed?.name === "ProposalCreated") {
        proposalId = parsed.args[0];
        break;
      }
    } catch {
      /* fall through to the topic form below */
    }
    // The id is the first indexed argument, so it is topics[1] whether or not
    // the ABI fragment above can decode the rest of the log.
    if (
      log.topics[0]?.toLowerCase() === PROPOSAL_CREATED.toLowerCase() &&
      log.topics.length >= 2
    ) {
      proposalId = BigInt(log.topics[1]);
      break;
    }
  }
  if (proposalId === undefined) {
    throw new Error(
      `propose confirmed in tx ${tx.hash} but no ProposalCreated event was found; ` +
        "read the governor's proposalCount to find the id",
    );
  }
  console.log(`  proposal ${proposalId.toString()} created, state ${STATE[Number(await governor.state(proposalId))]}`);
  console.log(
    `  next: vote For after the 48-hour delay (Coin/scripts/governance/vote-proposal.mjs --id ${proposalId.toString()}), ` +
      "then queue after the 7-day vote and execute after the 48-hour timelock.",
  );
  return proposalId.toString();
}

async function status(provider, verifier) {
  const registry = new ethers.Contract(REGISTRY, REGISTRY_ABI, provider);
  console.log(`\nRegistry verifier now: ${await registry.verifier()}`);
  if (verifier) console.log(`Target verifier:       ${verifier}`);
  const governor = new ethers.Contract(GOVERNOR, GOVERNOR_ABI, provider);
  for (let id = 20; id <= 30; id++) {
    try {
      const s = Number(await governor.state(id));
      console.log(`  proposal ${id}: ${STATE[s] ?? s}`);
    } catch {
      break;
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const provider = new ethers.JsonRpcProvider(args.rpc, 88008);
  console.log(`RPC ${args.rpc}  block ${await provider.getBlockNumber()}`);
  await explainCurrent(provider);

  let verifier = args.verifier;
  if (args.deploy) verifier = await deploy(provider, args.keyDir, args.execute);
  if (args.propose) {
    if (!verifier) throw new Error("--propose needs --verifier 0x…");
    await propose(provider, args.keyDir, verifier, args.execute);
  }
  if (args.status) await status(provider, verifier);
  if (!args.deploy && !args.propose && !args.status) {
    console.log("\nNothing selected. Use --deploy, --propose or --status.");
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
