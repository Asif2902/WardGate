import { ethers } from "../vendor/ethers.min.js";

const DISCONNECT_STORAGE_KEY = "wardgate_wallet_disconnected";

export function createWalletController(config, onChange) {
  let browserProvider = null;
  let signer = null;
  let account = null;
  let currentChainId = null;
  let listenersAttached = false;

  const targetChainId = Number(config.chainId || 44005);
  const targetChainHex = `0x${targetChainId.toString(16).toUpperCase()}`;

  function getEthereum() {
    return typeof window !== "undefined" ? window.ethereum : null;
  }

  function isManuallyDisconnected() {
    try {
      return localStorage.getItem(DISCONNECT_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  }

  function setManuallyDisconnected(flag) {
    try {
      if (flag) localStorage.setItem(DISCONNECT_STORAGE_KEY, "1");
      else localStorage.removeItem(DISCONNECT_STORAGE_KEY);
    } catch {
      // Ignore storage failures
    }
  }

  async function ensureQDayNetwork(eth) {
    try {
      await eth.request({
        method: "wallet_switchEthereumChain",
        params: [{ chainId: targetChainHex }],
      });
    } catch (switchErr) {
      if (switchErr?.code === 4902 || String(switchErr?.message || "").includes("Unrecognized chain")) {
        await eth.request({
          method: "wallet_addEthereumChain",
          params: [
            {
              chainId: targetChainHex,
              chainName: config.networkName || "QDay Aevum Testnet",
              nativeCurrency: { name: "tQDAY", symbol: "tQDAY", decimals: 18 },
              rpcUrls: [config.rpcUrl || "https://rpc-test.qday.info"],
              blockExplorerUrls: [config.explorerUrl || "https://explorer-test.qday.info"],
            },
          ],
        });
      } else {
        throw switchErr;
      }
    }
  }

  async function syncState() {
    const eth = getEthereum();
    if (!eth || !account) {
      signer = null;
      browserProvider = null;
      currentChainId = null;
      onChange(getState());
      return;
    }

    // Query eth_chainId directly from provider so chain switches reflect immediately without caching lag
    const chainHex = await eth.request({ method: "eth_chainId" });
    currentChainId = typeof chainHex === "string" ? Number.parseInt(chainHex, 16) : Number(chainHex);
    browserProvider = new ethers.BrowserProvider(eth);
    signer = currentChainId === targetChainId ? await browserProvider.getSigner() : null;
    onChange(getState());
  }

  function attachListeners(eth) {
    if (listenersAttached || !eth?.on) return;
    listenersAttached = true;

    eth.on("accountsChanged", async (accounts) => {
      if (isManuallyDisconnected()) return;
      account = accounts?.[0] ? ethers.getAddress(accounts[0]) : null;
      await syncState();
    });

    eth.on("chainChanged", async () => {
      if (!account) return;
      await syncState();
    });
  }

  async function connect() {
    const eth = getEthereum();
    if (!eth) {
      throw new Error("No injected Web3 wallet detected. Install MetaMask, Rabby, or OKX Wallet.");
    }
    setManuallyDisconnected(false);
    attachListeners(eth);

    const accounts = await eth.request({ method: "eth_requestAccounts" });
    if (!accounts || accounts.length === 0) {
      throw new Error("No wallet account selected.");
    }
    account = ethers.getAddress(accounts[0]);
    await ensureQDayNetwork(eth);
    await syncState();
    return getState();
  }

  async function disconnect() {
    const eth = getEthereum();
    setManuallyDisconnected(true);
    account = null;
    signer = null;
    browserProvider = null;
    currentChainId = null;

    // Best-effort EIP-2255 permission revocation if wallet supports it (e.g., MetaMask 11.9+)
    if (eth?.request) {
      try {
        await eth.request({
          method: "wallet_revokePermissions",
          params: [{ eth_accounts: {} }],
        });
      } catch {
        // Safe to ignore on wallets that do not implement wallet_revokePermissions
      }
    }

    onChange(getState());
  }

  async function switchNetwork() {
    const eth = getEthereum();
    if (!eth) throw new Error("No injected Web3 wallet detected.");
    await ensureQDayNetwork(eth);
    await syncState();
  }

  async function tryAutoReconnect() {
    const eth = getEthereum();
    if (!eth || isManuallyDisconnected()) return;
    attachListeners(eth);
    try {
      const accounts = await eth.request({ method: "eth_accounts" });
      if (accounts && accounts.length > 0) {
        account = ethers.getAddress(accounts[0]);
        await syncState();
      }
    } catch {
      // Ignore silent auto-reconnect failures
    }
  }

  function getState() {
    return {
      hasInjectedWallet: Boolean(getEthereum()),
      connected: Boolean(account),
      account,
      chainId: currentChainId,
      isCorrectNetwork: Boolean(account) && currentChainId === targetChainId,
      signer,
      browserProvider,
    };
  }

  return {
    connect,
    disconnect,
    switchNetwork,
    tryAutoReconnect,
    getState,
  };
}
