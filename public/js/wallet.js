import { ethers } from "../vendor/ethers.min.js";

const DISCONNECT_STORAGE_KEY = "wardgate_wallet_disconnected";
const LAST_WALLET_RDNS_KEY = "wardgate_wallet_rdns";

function svgDataUri(svg) {
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg.trim())}`;
}

/* Crisp self-hosted brand badges for desktop browser wallet extensions (no external CDNs) */
const WALLET_ICONS = {
  metamask: svgDataUri(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36">
      <rect width="36" height="36" rx="8" fill="#FFF3E6"/>
      <path d="M27.6 8.2 19.8 14l1.5-3.5z" fill="#E17726"/>
      <path d="M8.4 8.2 16.1 14l-1.4-3.5z" fill="#E27625"/>
      <path d="M24.8 22.8 22.7 26l4.5 1.2 1.3-4.3zM7.5 22.9l1.3 4.3 4.5-1.2-2.1-3.2z" fill="#E27625"/>
      <path d="M13 16.5 11.7 18.4l4.4.2-.1-4.8zM23 16.5l-3.1-2.8-.1 4.9 4.5-.2z" fill="#E27625"/>
      <path d="M13.3 26l2.7-1.3-2.3-1.8zM20 24.7l2.7 1.3-.4-3.1z" fill="#E27625"/>
      <path d="M16 20.5h4l-.6 3.2-1.4 1-1.4-1z" fill="#233447"/>
      <path d="M14.5 19.6l1.7.8-.2 2.2zM21.5 19.6l-1.5 3-.2-2.2z" fill="#CD6116"/>
      <path d="M27.6 8.2 28.8 14.4l-2.6 2.1 1.6 1.2-1.2.9 1.6 1.3-1.1 1-4.3-2.5.1-4.4zM8.4 8.2 7.2 14.4l2.6 2.1-1.6 1.2 1.2.9-1.6 1.3 1.1 1 4.3-2.5-.1-4.4z" fill="#F6851B"/>
    </svg>`
  ),
  rabby: svgDataUri(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36">
      <rect width="36" height="36" rx="8" fill="#7084FF"/>
      <path d="M11 23.5c0-4.2 3.2-7.5 7.6-7.5 3.8 0 6.8 2.4 6.8 5.5 0 2.6-2 4.5-4.9 4.5h-6.8c-1.5 0-2.7-1.1-2.7-2.5Z" fill="#FFFFFF"/>
      <path d="M15.4 16.5c-1.8-2.3-2.7-5-1.5-6.2 1.2-1.1 3.7.3 5.2 2.8" stroke="#FFFFFF" stroke-width="2.4" stroke-linecap="round" fill="none"/>
      <path d="M20.2 16.2c.6-2.8 2.1-5 3.6-4.7 1.5.3 1.6 3.1.4 5.6" stroke="#FFFFFF" stroke-width="2.4" stroke-linecap="round" fill="none"/>
      <circle cx="20.6" cy="21.4" r="1.2" fill="#7084FF"/>
    </svg>`
  ),
  rainbow: svgDataUri(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36">
      <rect width="36" height="36" rx="8" fill="#174299"/>
      <path d="M9 24a15 15 0 0 1 15-15h3v4h-3a11 11 0 0 0-11 11v3H9z" fill="#FF494A"/>
      <path d="M13 24a11 11 0 0 1 11-11h3v4h-3a7 7 0 0 0-7 7v3h-4z" fill="#FFD12F"/>
      <path d="M17 24a7 7 0 0 1 7-7h3v4h-3a3 3 0 0 0-3 3v3h-4z" fill="#00AAFF"/>
    </svg>`
  ),
  coinbase: svgDataUri(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36">
      <rect width="36" height="36" rx="8" fill="#0052FF"/>
      <circle cx="18" cy="18" r="10" fill="#FFFFFF"/>
      <rect x="14.5" y="14.5" width="7" height="7" rx="1.6" fill="#0052FF"/>
    </svg>`
  ),
  phantom: svgDataUri(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36">
      <rect width="36" height="36" rx="8" fill="#AB9FF2"/>
      <path d="M10.5 23.8c0-6.5 4.2-12.3 10.6-12.3 3.7 0 5.9 2.2 5.9 5.3 0 4.6-4.4 9.5-10.4 9.5-1.9 0-3.1-.5-4-1.3-.8-.7-2.1.3-2.1-1.2Z" fill="#FFFFFF"/>
      <circle cx="19.5" cy="16.8" r="1.4" fill="#3C315B"/>
      <circle cx="23.4" cy="16.8" r="1.4" fill="#3C315B"/>
    </svg>`
  ),
  okx: svgDataUri(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36">
      <rect width="36" height="36" rx="8" fill="#141414"/>
      <rect x="9" y="9" width="5.5" height="5.5" rx="1" fill="#FFFFFF"/>
      <rect x="21.5" y="9" width="5.5" height="5.5" rx="1" fill="#FFFFFF"/>
      <rect x="15.25" y="15.25" width="5.5" height="5.5" rx="1" fill="#FFFFFF"/>
      <rect x="9" y="21.5" width="5.5" height="5.5" rx="1" fill="#FFFFFF"/>
      <rect x="21.5" y="21.5" width="5.5" height="5.5" rx="1" fill="#FFFFFF"/>
    </svg>`
  ),
  generic: svgDataUri(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36">
      <rect width="36" height="36" rx="8" fill="#4F46E5"/>
      <path d="M25 14v-2a1.5 1.5 0 0 0-1.5-1.5h-11A1.5 1.5 0 0 0 11 12v12a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 25 24v-2" stroke="#FFFFFF" stroke-width="1.8" fill="none" stroke-linecap="round"/>
      <rect x="20" y="15.5" width="6" height="5" rx="1.2" stroke="#FFFFFF" stroke-width="1.8" fill="none"/>
    </svg>`
  ),
};

export const POPULAR_DESKTOP_WALLETS = [
  {
    id: "metamask",
    name: "MetaMask",
    rdnsList: ["io.metamask", "io.metamask.flask"],
    icon: WALLET_ICONS.metamask,
    installUrl: "https://metamask.io/download/",
    tagline: "Most widely used EVM browser extension",
  },
  {
    id: "rabby",
    name: "Rabby Wallet",
    rdnsList: ["io.rabby"],
    icon: WALLET_ICONS.rabby,
    installUrl: "https://rabby.io/",
    tagline: "Pre-sign transaction security checks",
  },
  {
    id: "rainbow",
    name: "Rainbow",
    rdnsList: ["me.rainbow"],
    icon: WALLET_ICONS.rainbow,
    installUrl: "https://rainbow.me/download",
    tagline: "Fast multi-chain desktop browser wallet",
  },
  {
    id: "coinbase",
    name: "Coinbase Wallet",
    rdnsList: ["com.coinbase.wallet"],
    icon: WALLET_ICONS.coinbase,
    installUrl: "https://www.coinbase.com/wallet/downloads",
    tagline: "Self-custodial wallet by Coinbase",
  },
  {
    id: "phantom",
    name: "Phantom",
    rdnsList: ["app.phantom"],
    icon: WALLET_ICONS.phantom,
    installUrl: "https://phantom.app/download",
    tagline: "Multi-chain desktop browser extension",
  },
  {
    id: "okx",
    name: "OKX Wallet",
    rdnsList: ["com.okex.wallet"],
    icon: WALLET_ICONS.okx,
    installUrl: "https://www.okx.com/web3",
    tagline: "Multi-chain EVM browser extension",
  },
];

function inferLegacyWalletMeta(eth) {
  if (eth.isRabby) return { rdns: "io.rabby", name: "Rabby Wallet", icon: WALLET_ICONS.rabby };
  if (eth.isRainbow) return { rdns: "me.rainbow", name: "Rainbow", icon: WALLET_ICONS.rainbow };
  if (eth.isCoinbaseWallet) return { rdns: "com.coinbase.wallet", name: "Coinbase Wallet", icon: WALLET_ICONS.coinbase };
  if (eth.isPhantom) return { rdns: "app.phantom", name: "Phantom", icon: WALLET_ICONS.phantom };
  if (eth.isOkxWallet || eth.isOKExWallet) return { rdns: "com.okex.wallet", name: "OKX Wallet", icon: WALLET_ICONS.okx };
  if (eth.isBraveWallet) return { rdns: "com.brave.wallet", name: "Brave Wallet", icon: WALLET_ICONS.generic };
  if (eth.isMetaMask) return { rdns: "io.metamask", name: "MetaMask", icon: WALLET_ICONS.metamask };
  return { rdns: "injected.browser", name: "Browser Wallet", icon: WALLET_ICONS.generic };
}

function normalizeRdns(rdns, name = "") {
  if (rdns && typeof rdns === "string") return rdns.toLowerCase();
  return `injected.${String(name || "wallet").toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
}

export function createWalletController(config, onChange, onProvidersChange = null) {
  let activeProvider = null;
  let activeWalletInfo = null;
  let browserProvider = null;
  let signer = null;
  let account = null;
  let currentChainId = null;

  let boundProvider = null;
  let boundHandlers = null;

  const discoveredByRdns = new Map();
  const targetChainId = Number(config.chainId || 44005);
  const targetChainHex = `0x${targetChainId.toString(16).toLowerCase()}`;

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
    } catch {}
  }

  function getLastWalletRdns() {
    try {
      return localStorage.getItem(LAST_WALLET_RDNS_KEY) || null;
    } catch {
      return null;
    }
  }

  function setLastWalletRdns(rdns) {
    try {
      if (rdns) localStorage.setItem(LAST_WALLET_RDNS_KEY, rdns);
      else localStorage.removeItem(LAST_WALLET_RDNS_KEY);
    } catch {}
  }

  function registerAnnouncedProvider(detail) {
    if (!detail?.provider || !detail?.info) return;
    const rdns = normalizeRdns(detail.info.rdns, detail.info.name);
    const catalogMatch = POPULAR_DESKTOP_WALLETS.find(
      (w) => w.rdnsList.includes(rdns) || w.name.toLowerCase() === String(detail.info.name || "").toLowerCase()
    );
    const entry = {
      uuid: detail.info.uuid || rdns,
      rdns,
      name: detail.info.name || catalogMatch?.name || "Browser Wallet",
      icon: detail.info.icon || catalogMatch?.icon || WALLET_ICONS.generic,
      provider: detail.provider,
      source: "eip6963",
    };
    discoveredByRdns.set(rdns, entry);
    if (typeof onProvidersChange === "function") {
      onProvidersChange(getWalletCatalog());
    }
  }

  function initDiscovery() {
    if (typeof window === "undefined") return;
    window.addEventListener("eip6963:announceProvider", (event) => {
      registerAnnouncedProvider(event.detail);
    });
    window.dispatchEvent(new Event("eip6963:requestProvider"));
  }

  function getInstalledWallets() {
    const list = Array.from(discoveredByRdns.values());

    // Fallback to legacy window.ethereum only if no EIP-6963 wallet announced itself
    if (list.length === 0 && typeof window !== "undefined" && window.ethereum) {
      const legacyProviders = Array.isArray(window.ethereum.providers) && window.ethereum.providers.length > 0
        ? window.ethereum.providers
        : [window.ethereum];
      const seen = new Set();
      for (const eth of legacyProviders) {
        if (!eth || typeof eth.request !== "function") continue;
        const meta = inferLegacyWalletMeta(eth);
        if (seen.has(meta.rdns)) continue;
        seen.add(meta.rdns);
        list.push({
          uuid: meta.rdns,
          rdns: meta.rdns,
          name: meta.name,
          icon: meta.icon,
          provider: eth,
          source: "legacy",
        });
      }
    }

    const lastRdns = getLastWalletRdns();
    return list
      .map((item) => ({
        ...item,
        installed: true,
        recent: Boolean(lastRdns && item.rdns === lastRdns),
      }))
      .sort((a, b) => {
        if (a.recent !== b.recent) return a.recent ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  }

  function getWalletCatalog() {
    const installed = getInstalledWallets();
    const installedRdns = new Set(installed.map((w) => w.rdns));
    const installedNames = new Set(installed.map((w) => w.name.toLowerCase()));

    const popular = POPULAR_DESKTOP_WALLETS.filter(
      (w) =>
        !w.rdnsList.some((r) => installedRdns.has(r)) &&
        !installedNames.has(w.name.toLowerCase())
    ).map((w) => ({
      ...w,
      rdns: w.rdnsList[0],
      installed: false,
      recent: false,
    }));

    return { installed, popular };
  }

  function detachListeners() {
    if (!boundProvider || !boundHandlers) return;
    if (typeof boundProvider.removeListener === "function") {
      boundProvider.removeListener("accountsChanged", boundHandlers.onAccountsChanged);
      boundProvider.removeListener("chainChanged", boundHandlers.onChainChanged);
      boundProvider.removeListener("disconnect", boundHandlers.onDisconnect);
    }
    boundProvider = null;
    boundHandlers = null;
  }

  function attachListeners(eth) {
    if (!eth?.on) return;
    if (boundProvider === eth) return;
    detachListeners();

    const onAccountsChanged = async (accounts) => {
      if (isManuallyDisconnected()) return;
      account = accounts?.[0] ? ethers.getAddress(accounts[0]) : null;
      if (!account) {
        activeProvider = null;
        activeWalletInfo = null;
      }
      await syncState();
    };

    const onChainChanged = async () => {
      if (!account) return;
      await syncState();
    };

    const onDisconnect = async () => {
      account = null;
      signer = null;
      browserProvider = null;
      currentChainId = null;
      onChange(getState());
    };

    eth.on("accountsChanged", onAccountsChanged);
    eth.on("chainChanged", onChainChanged);
    eth.on("disconnect", onDisconnect);

    boundProvider = eth;
    boundHandlers = { onAccountsChanged, onChainChanged, onDisconnect };
  }

  async function ensureQDayNetwork(eth) {
    try {
      const existingHex = await eth.request({ method: "eth_chainId" });
      const existingId = typeof existingHex === "string" ? Number.parseInt(existingHex, 16) : Number(existingHex);
      if (existingId === targetChainId) return;
    } catch {
      // Proceed to switch/add network
    }

    try {
      await eth.request({
        method: "wallet_switchEthereumChain",
        params: [{ chainId: targetChainHex }],
      });
    } catch (switchErr) {
      const code = switchErr?.code ?? switchErr?.data?.originalError?.code;
      if (code === 4902 || String(switchErr?.message || "").includes("Unrecognized chain")) {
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
    const eth = activeProvider;
    if (!eth || !account) {
      signer = null;
      browserProvider = null;
      currentChainId = null;
      onChange(getState());
      return;
    }

    const chainHex = await eth.request({ method: "eth_chainId" });
    currentChainId = typeof chainHex === "string" ? Number.parseInt(chainHex, 16) : Number(chainHex);
    browserProvider = new ethers.BrowserProvider(eth);
    signer = currentChainId === targetChainId ? await browserProvider.getSigner() : null;
    onChange(getState());
  }

  async function connect(selectedEntry = null) {
    const installed = getInstalledWallets();
    let target = selectedEntry;

    if (!target) {
      const lastRdns = getLastWalletRdns();
      target = installed.find((w) => w.rdns === lastRdns) || installed[0] || null;
    } else if (typeof selectedEntry === "string") {
      target = installed.find((w) => w.rdns === selectedEntry) || null;
    }

    if (!target?.provider) {
      throw new Error("No desktop Web3 wallet extension detected. Install MetaMask, Rabby, or Coinbase Wallet.");
    }

    const eth = target.provider;
    setManuallyDisconnected(false);
    attachListeners(eth);

    const accounts = await eth.request({ method: "eth_requestAccounts" });
    if (!accounts || accounts.length === 0) {
      throw new Error("No wallet account selected.");
    }

    activeProvider = eth;
    activeWalletInfo = {
      name: target.name,
      rdns: target.rdns,
      icon: target.icon,
    };
    setLastWalletRdns(target.rdns);
    account = ethers.getAddress(accounts[0]);

    await ensureQDayNetwork(eth);
    await syncState();
    return getState();
  }

  async function disconnect() {
    const eth = activeProvider;
    setManuallyDisconnected(true);
    detachListeners();
    activeProvider = null;
    activeWalletInfo = null;
    account = null;
    signer = null;
    browserProvider = null;
    currentChainId = null;

    if (eth?.request) {
      try {
        await eth.request({
          method: "wallet_revokePermissions",
          params: [{ eth_accounts: {} }],
        });
      } catch {
        // Safe to ignore on wallets that do not implement EIP-2255 revocation
      }
    }

    onChange(getState());
  }

  async function switchNetwork() {
    if (!activeProvider) {
      throw new Error("Connect a desktop Web3 wallet first.");
    }
    await ensureQDayNetwork(activeProvider);
    await syncState();
  }

  async function tryAutoReconnect() {
    if (isManuallyDisconnected()) return;

    // Brief yield so EIP-6963 extensions finish announcing before silent reconnect
    await new Promise((r) => setTimeout(r, 80));
    const installed = getInstalledWallets();
    if (installed.length === 0) return;

    const lastRdns = getLastWalletRdns();
    const candidates = lastRdns
      ? [
          ...installed.filter((w) => w.rdns === lastRdns),
          ...installed.filter((w) => w.rdns !== lastRdns),
        ]
      : installed;

    for (const candidate of candidates) {
      try {
        const accounts = await candidate.provider.request({ method: "eth_accounts" });
        if (accounts && accounts.length > 0) {
          activeProvider = candidate.provider;
          activeWalletInfo = {
            name: candidate.name,
            rdns: candidate.rdns,
            icon: candidate.icon,
          };
          attachListeners(candidate.provider);
          account = ethers.getAddress(accounts[0]);
          await syncState();
          return;
        }
      } catch {
        // Ignore silent auto-reconnect failures on individual providers
      }
    }
  }

  function getState() {
    const installed = getInstalledWallets();
    return {
      hasInjectedWallet: installed.length > 0,
      installedCount: installed.length,
      connected: Boolean(account),
      account,
      chainId: currentChainId,
      isCorrectNetwork: Boolean(account) && currentChainId === targetChainId,
      signer,
      browserProvider,
      walletName: activeWalletInfo?.name || null,
      walletRdns: activeWalletInfo?.rdns || null,
      walletIcon: activeWalletInfo?.icon || null,
    };
  }

  initDiscovery();

  return {
    connect,
    disconnect,
    switchNetwork,
    tryAutoReconnect,
    getState,
    getInstalledWallets,
    getWalletCatalog,
  };
}
