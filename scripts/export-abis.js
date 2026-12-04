import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

const ERC20_ABI = [
  "function name() view returns (string)",
  "function version() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 value) returns (bool)",
  "function transfer(address to, uint256 value) returns (bool)",
  "function nonces(address owner) view returns (uint256)",
  "function DOMAIN_SEPARATOR() view returns (bytes32)",
  "function eip712Domain() view returns (bytes1 fields, string name, string version, uint256 chainId, address verifyingContract, bytes32 salt, uint256[] extensions)",
  "function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event Approval(address indexed owner, address indexed spender, uint256 value)",
];

export const MULTICALL3_ABI = [
  "function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) payable returns (tuple(bool success, bytes returnData)[] returnData)",
  "function getEthBalance(address addr) view returns (uint256 balance)",
];

function readAbi(contractFile, contractName) {
  const artifactPath = path.join(ROOT_DIR, "artifacts", "contracts", contractFile, `${contractName}.json`);
  const parsed = JSON.parse(fs.readFileSync(artifactPath, "utf8"));
  return parsed.abi;
}

export function exportAllSharedAbis() {
  const registryV1Abi = readAbi("ERC8004Registry.sol", "ERC8004Registry");
  const vaultV1Abi = readAbi("WardGateVault.sol", "WardGateVault");
  const registryV2Abi = readAbi("ERC8004RegistryV2.sol", "ERC8004RegistryV2");
  const vaultV2Abi = readAbi("WardGateVaultV2.sol", "WardGateVaultV2");
  const factoryAbi = readAbi("WardGateVaultFactory.sol", "WardGateVaultFactory");
  const pqVerifierAbi = readAbi("WotsMerkleVerifier.sol", "WotsMerkleVerifier");

  const content = `// Auto-generated from Hardhat build artifacts by scripts/export-abis.js
// Do not edit manually; run \`node scripts/export-abis.js\` after \`npx hardhat compile\`.

export const ERC20_ABI = ${JSON.stringify(ERC20_ABI, null, 2)};

export const MULTICALL3_ABI = ${JSON.stringify(MULTICALL3_ABI, null, 2)};

export const ERC8004_REGISTRY_ABI = ${JSON.stringify(registryV1Abi, null, 2)};

export const WARDGATE_VAULT_ABI = ${JSON.stringify(vaultV1Abi, null, 2)};

export const ERC8004_REGISTRY_V2_ABI = ${JSON.stringify(registryV2Abi, null, 2)};

export const WARDGATE_VAULT_V2_ABI = ${JSON.stringify(vaultV2Abi, null, 2)};

export const WARDGATE_FACTORY_ABI = ${JSON.stringify(factoryAbi, null, 2)};

export const WOTS_MERKLE_VERIFIER_ABI = ${JSON.stringify(pqVerifierAbi, null, 2)};
`;

  fs.mkdirSync(path.join(ROOT_DIR, "shared"), { recursive: true });
  fs.mkdirSync(path.join(ROOT_DIR, "public", "js"), { recursive: true });
  fs.writeFileSync(path.join(ROOT_DIR, "shared", "abis.js"), content, "utf8");
  fs.writeFileSync(path.join(ROOT_DIR, "public", "js", "abis.js"), content, "utf8");
  console.log("Exported V1 + V2 + Factory + Multicall3 ABIs to shared/abis.js and public/js/abis.js");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  exportAllSharedAbis();
}
