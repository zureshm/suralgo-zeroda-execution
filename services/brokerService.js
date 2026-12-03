const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const logger = require("../utils/logger");

// Kite Connect API Base URL
const KITE_BASE_URL = "https://api.kite.trade";
const KITE_VERSION = "3";

// Broker session state
let apiKey = null;
let apiSecret = null;
let accessToken = null;
let userId = null;
let userName = null;
let isLoggedIn = false;
let loginTime = null;

// Symbol cache: input symbol -> Kite tradingsymbol
const symbolCache = {};

// In-memory instruments master table: exchange -> array of instrument objects
const instrumentsMaster = {
  NFO: null,
  BFO: null,
  lastLoaded: 0,
};

// ── Session persistence (survives process restarts until Kite's daily expiry) ──

const SESSION_FILE = path.join(__dirname, "..", ".zeroda-session.json");

function persistSession() {
  try {
    fs.writeFileSync(
      SESSION_FILE,
      JSON.stringify({ apiKey, accessToken, userId, userName, loginTime }),
      "utf8"
    );
  } catch (err) {
    logger.warn(`Failed to persist Kite session: ${err.message}`);
  }
}

function clearPersistedSession() {
  try {
    if (fs.existsSync(SESSION_FILE)) fs.unlinkSync(SESSION_FILE);
  } catch (err) {
    logger.warn(`Failed to clear persisted Kite session: ${err.message}`);
  }
}

// Restore session from disk, then validate in background — a stale token
// (Kite expires sessions ~7:30am next day) gets cleared so callers see logged-out
function restorePersistedSession() {
  try {
    if (!fs.existsSync(SESSION_FILE)) return;

    const saved = JSON.parse(fs.readFileSync(SESSION_FILE, "utf8"));
    if (!saved.apiKey || !saved.accessToken) return;

    apiKey = saved.apiKey;
    accessToken = saved.accessToken;
    userId = saved.userId || null;
    userName = saved.userName || null;
    loginTime = saved.loginTime || null;
    isLoggedIn = true;

    logger.info("Restored persisted Kite session — validating...", { userId });

    kiteRequest("/user/margins")
      .then(() => logger.info("Persisted Kite session is still valid"))
      .catch((err) => {
        logger.warn(`Persisted Kite session is stale — clearing: ${err.message}`);
        apiKey = null;
        apiSecret = null;
        accessToken = null;
        userId = null;
        userName = null;
        isLoggedIn = false;
        loginTime = null;
        clearPersistedSession();
      });
  } catch (err) {
    logger.warn(`Failed to restore persisted Kite session: ${err.message}`);
  }
}

restorePersistedSession();

// ── Helper: Make Kite API request ──────────────────────────────────────────

async function kiteRequest(endpoint, { method = "GET", body = null, isForm = true } = {}) {
  const url = `${KITE_BASE_URL}${endpoint}`;

  const headers = {
    "X-Kite-Version": KITE_VERSION,
  };

  if (apiKey && accessToken) {
    headers["Authorization"] = `token ${apiKey}:${accessToken}`;
  }

  const options = {
    method,
    headers,
  };

  if (body) {
    if (isForm) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      if (typeof body === "string") {
        options.body = body;
      } else {
        const params = new URLSearchParams();
        for (const [k, v] of Object.entries(body)) {
          if (v !== undefined && v !== null) {
            params.append(k, String(v));
          }
        }
        options.body = params.toString();
      }
    } else {
      headers["Content-Type"] = "application/json";
      options.body = JSON.stringify(body);
    }
  }

  logger.info(`Kite API ${method} ${endpoint}`);

  const response = await fetch(url, options);
  const text = await response.text();

  let result;
  try {
    result = JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON from Kite (${response.status}): ${text.slice(0, 200)}`);
  }

  if (result.status === "error") {
    throw new Error(result.message || `Kite API error on ${endpoint}`);
  }

  return result;
}

// ── Instruments Loader & Symbol Resolution ──────────────────────────────────

const MONTH_MAP = {
  JAN: "1",
  FEB: "2",
  MAR: "3",
  APR: "4",
  MAY: "5",
  JUN: "6",
  JUL: "7",
  AUG: "8",
  SEP: "9",
  OCT: "O",
  NOV: "N",
  DEC: "D",
};

// Convert Angel One / generic symbol format to Kite format
// Angel format: {UNDERLYING}{DD}{MON}{YY}{STRIKE}{CE|PE} e.g. NIFTY25AUG2624450CE
// Zerodha weekly format: {UNDERLYING}{YY}{M}{DD}{STRIKE}{CE|PE} e.g. NIFTY2682524450CE
// Zerodha monthly format: {UNDERLYING}{YY}{MON}{STRIKE}{CE|PE} e.g. NIFTY26AUG24450CE
function convertSymbolFormat(symbol) {
  if (!symbol) return symbol;

  const match = symbol.match(/^([A-Z]+)(\d{2})([A-Z]{3})(\d{2})(\d+)(CE|PE)$/);
  if (!match) return symbol;

  const [, underlying, day, monthStr, year, strike, optType] = match;
  const monthCode = MONTH_MAP[monthStr.toUpperCase()];

  // Return potential weekly format as primary candidate
  if (monthCode) {
    const weeklyCandidate = `${underlying}${year}${monthCode}${day}${strike}${optType}`;
    const monthlyCandidate = `${underlying}${year}${monthStr.toUpperCase()}${strike}${optType}`;
    return { weeklyCandidate, monthlyCandidate, raw: symbol };
  }

  return { weeklyCandidate: symbol, monthlyCandidate: symbol, raw: symbol };
}

// Fetch and cache instruments dump from Kite API
async function loadInstruments(exchange = "NFO") {
  try {
    const now = Date.now();
    // Cache for 6 hours
    if (instrumentsMaster[exchange] && now - instrumentsMaster.lastLoaded < 6 * 3600 * 1000) {
      return instrumentsMaster[exchange];
    }

    logger.info(`Fetching instruments dump for ${exchange}...`);
    const res = await fetch(`${KITE_BASE_URL}/instruments/${exchange}`);
    const csv = await res.text();

    const lines = csv.split("\n");
    if (lines.length < 2) return [];

    const headers = lines[0].split(",").map((h) => h.trim());
    const tsymIdx = headers.indexOf("tradingsymbol");
    const strikeIdx = headers.indexOf("strike");
    const typeIdx = headers.indexOf("instrument_type");
    const expiryIdx = headers.indexOf("expiry");
    const tokenIdx = headers.indexOf("instrument_token");

    const list = [];
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      const cols = line.split(",");
      if (cols.length < headers.length) continue;

      list.push({
        tradingsymbol: cols[tsymIdx]?.replace(/"/g, "").trim(),
        strike: parseFloat(cols[strikeIdx]),
        instrument_type: cols[typeIdx]?.replace(/"/g, "").trim(),
        expiry: cols[expiryIdx]?.replace(/"/g, "").trim(),
        instrument_token: cols[tokenIdx]?.replace(/"/g, "").trim(),
      });
    }

    instrumentsMaster[exchange] = list;
    instrumentsMaster.lastLoaded = now;
    logger.info(`Loaded ${list.length} instruments for ${exchange}`);
    return list;
  } catch (err) {
    logger.warn(`Failed to fetch instruments for ${exchange}: ${err.message}`);
    return [];
  }
}

// Resolve any incoming symbol to exact Kite tradingsymbol
async function resolveTradingsymbol(symbol, exchange) {
  if (symbolCache[symbol]) return symbolCache[symbol];

  // Try direct match or format conversion
  const converted = convertSymbolFormat(symbol);
  if (typeof converted === "string") {
    symbolCache[symbol] = converted;
    return converted;
  }

  const { weeklyCandidate, monthlyCandidate } = converted;

  // Try to lookup from live instruments master
  const instruments = await loadInstruments(exchange);
  if (instruments && instruments.length > 0) {
    // 1. Exact match on weekly candidate
    const weeklyMatch = instruments.find((i) => i.tradingsymbol === weeklyCandidate);
    if (weeklyMatch) {
      symbolCache[symbol] = weeklyMatch.tradingsymbol;
      logger.info(`Resolved symbol (weekly match): ${symbol} → ${weeklyMatch.tradingsymbol}`);
      return weeklyMatch.tradingsymbol;
    }

    // 2. Exact match on monthly candidate
    const monthlyMatch = instruments.find((i) => i.tradingsymbol === monthlyCandidate);
    if (monthlyMatch) {
      symbolCache[symbol] = monthlyMatch.tradingsymbol;
      logger.info(`Resolved symbol (monthly match): ${symbol} → ${monthlyMatch.tradingsymbol}`);
      return monthlyMatch.tradingsymbol;
    }

    // 3. Match by strike and instrument_type
    const match = symbol.match(/^([A-Z]+)(\d{2})([A-Z]{3})(\d{2})(\d+)(CE|PE)$/);
    if (match) {
      const [, underlying, day, monthStr, year, strikeStr, optType] = match;
      const targetStrike = parseFloat(strikeStr);

      const candidate = instruments.find(
        (i) =>
          i.strike === targetStrike &&
          i.instrument_type === optType &&
          i.tradingsymbol.startsWith(underlying) &&
          (i.tradingsymbol.includes(monthStr) || i.tradingsymbol.includes(day))
      );

      if (candidate) {
        symbolCache[symbol] = candidate.tradingsymbol;
        logger.info(`Resolved symbol (property match): ${symbol} → ${candidate.tradingsymbol}`);
        return candidate.tradingsymbol;
      }
    }
  }

  // Fallback to weekly candidate or raw symbol
  const fallback = weeklyCandidate || symbol;
  symbolCache[symbol] = fallback;
  logger.info(`Symbol fallback used: ${symbol} → ${fallback}`);
  return fallback;
}

// Infer exchange from symbol name: SENSEX / BANKEX → BFO, everything else → NFO
function getExchangeForSymbol(symbol) {
  if (symbol && (symbol.startsWith("SENSEX") || symbol.startsWith("BANKEX"))) {
    return "BFO";
  }
  return "NFO";
}

// ── Login ──────────────────────────────────────────────────────────────────

async function login({ apiKey: _apiKey, apiSecret: _apiSecret, requestToken, accessToken: _accessToken, userId: _userId } = {}) {
  try {
    const finalApiKey = _apiKey || process.env.ZERODHA_API_KEY;
    const finalApiSecret = _apiSecret || process.env.ZERODHA_API_SECRET;
    let finalAccessToken = _accessToken || process.env.ZERODHA_ACCESS_TOKEN;
    let finalUserId = _userId || process.env.ZERODHA_USER_ID;

    if (!finalApiKey) {
      throw new Error("Missing apiKey — ZERODHA_API_KEY is required");
    }

    // Case 1: Exchange requestToken for session accessToken
    if (requestToken && finalApiSecret) {
      const checksum = crypto
        .createHash("sha256")
        .update(`${finalApiKey}${requestToken}${finalApiSecret}`)
        .digest("hex");

      logger.info("Exchanging request_token for Kite session...");

      const tokenRes = await kiteRequest("/session/token", {
        method: "POST",
        body: {
          api_key: finalApiKey,
          request_token: requestToken,
          checksum,
        },
      });

      if (tokenRes.status === "success" && tokenRes.data?.access_token) {
        finalAccessToken = tokenRes.data.access_token;
        finalUserId = tokenRes.data.user_id || finalUserId;
        userName = tokenRes.data.user_name || tokenRes.data.user_shortname || null;
        logger.info("Kite session generated successfully", { userId: finalUserId, userName });
      } else {
        throw new Error(tokenRes.message || "Session generation failed");
      }
    }

    if (!finalAccessToken) {
      throw new Error("Missing credentials — requestToken + apiSecret (or accessToken) required");
    }

    // Set state
    apiKey = finalApiKey;
    apiSecret = finalApiSecret;
    accessToken = finalAccessToken;
    userId = finalUserId;

    // Test session by fetching margins
    let marginsData = null;
    try {
      const marginsRes = await kiteRequest("/user/margins");
      marginsData = marginsRes.data;
      logger.info("Kite session validated via margins call");
    } catch (err) {
      logger.warn("Margins call during login test failed", { message: err.message });
    }

    isLoggedIn = true;
    loginTime = new Date().toISOString();

    persistSession();

    // Preload instruments in background for fast order resolution
    loadInstruments("NFO").catch(() => {});
    loadInstruments("BFO").catch(() => {});

    logger.info("Zerodha broker login success", {
      userId,
      userName,
      loginTime,
    });

    return {
      success: true,
      userId,
      userName,
      loginTime,
      margins: marginsData,
    };
  } catch (error) {
    isLoggedIn = false;
    accessToken = null;
    userId = null;
    userName = null;
    logger.error("Zerodha broker login failed", { message: error.message });
    throw error;
  }
}

// ── Session Status ─────────────────────────────────────────────────────────

function getStatus() {
  return {
    isLoggedIn,
    broker: process.env.BROKER || "zerodha",
    userId: isLoggedIn ? userId : null,
    userName: isLoggedIn ? userName : null,
    loginTime,
  };
}

// Credentials for internal services (zeroda-feed) — only when logged in
function getSessionCredentials() {
  return {
    isLoggedIn,
    apiKey: isLoggedIn ? apiKey : null,
    accessToken: isLoggedIn ? accessToken : null,
    userId: isLoggedIn ? userId : null,
    loginTime: isLoggedIn ? loginTime : null,
  };
}

// ── Logout ─────────────────────────────────────────────────────────────────

async function logout() {
  const wasLoggedIn = isLoggedIn;
  if (apiKey && accessToken) {
    try {
      await kiteRequest(`/session/token?api_key=${encodeURIComponent(apiKey)}&access_token=${encodeURIComponent(accessToken)}`, {
        method: "DELETE",
      });
    } catch (err) {
      logger.warn("Kite session token invalidate error", { message: err.message });
    }
  }

  apiKey = null;
  apiSecret = null;
  accessToken = null;
  userId = null;
  userName = null;
  isLoggedIn = false;
  loginTime = null;

  clearPersistedSession();

  logger.info("Zerodha broker session logged out", { wasLoggedIn });
  return { success: true, message: "Logged out" };
}

// ── Ensure Logged In ───────────────────────────────────────────────────────

function ensureSession() {
  if (!isLoggedIn || !accessToken || !apiKey) {
    throw new Error("Not logged in — call /auth/login first with apiKey, apiSecret, and requestToken");
  }
}

// ── Account Funds / Margins ────────────────────────────────────────────────

async function getFunds() {
  ensureSession();

  try {
    const response = await kiteRequest("/user/margins");
    const equity = response.data?.equity || {};
    const available = equity.available || {};
    const utilised = equity.utilised || {};

    const availableCash = parseFloat(available.cash || "0");
    const liveBalance = parseFloat(available.live_balance || available.cash || "0");
    const openingBalance = parseFloat(available.opening_balance || "0");
    const collateral = parseFloat(available.collateral || "0");
    const intradayPayin = parseFloat(available.intraday_payin || "0");
    const adhocMargin = parseFloat(available.adhoc_margin || "0");

    const utilisedDebits = parseFloat(utilised.debits || "0");
    const utilisedSpan = parseFloat(utilised.span || "0");
    const utilisedExposure = parseFloat(utilised.exposure || "0");
    const utilisedOptionPremium = parseFloat(utilised.option_premium || "0");
    const m2mRealized = parseFloat(utilised.m2m_realised || "0");
    const m2mUnrealized = parseFloat(utilised.m2m_unrealised || "0");
    const net = parseFloat(equity.net || "0");

    return {
      success: true,
      net,
      availableCash,
      liveBalance,
      openingBalance,
      collateral,
      intradayPayin,
      adhocMargin,
      utilisedDebits,
      utilisedSpan,
      utilisedExposure,
      utilisedOptionPremium,
      m2mRealized,
      m2mUnrealized,
      raw: response.data,
    };
  } catch (error) {
    logger.error("Get Zerodha funds failed", { message: error.message });
    throw error;
  }
}

// ── Order Mapping Helpers ──────────────────────────────────────────────────

function mapOrderType(type) {
  const map = {
    MARKET: "MARKET",
    MKT: "MARKET",
    LIMIT: "LIMIT",
    LMT: "LIMIT",
    SL: "SL",
    "SL-LMT": "SL",
    STOPLOSS_LIMIT: "SL",
    "SL-M": "SL-M",
    "SL-MKT": "SL-M",
    SLM: "SL-M",
    STOPLOSS_MARKET: "SL-M",
  };
  return map[(type || "").toUpperCase()] || "MARKET";
}

function mapProductType(type) {
  const map = {
    INTRADAY: "MIS",
    MIS: "MIS",
    I: "MIS",
    NRML: "NRML",
    CARRYFORWARD: "NRML",
    M: "NRML",
    CNC: "CNC",
    DELIVERY: "CNC",
    C: "CNC",
  };
  return map[(type || "").toUpperCase()] || "MIS";
}

// ── Place Order (MARKET / LIMIT / SL / SL-M) ────────────────────────────────

async function placeOrder({
  symbol,
  qty,
  side,
  orderType = "MARKET",
  productType = "INTRADAY",
  price,
  triggerPrice,
  exchange: providedExchange,
  tag = "suralgo",
}) {
  ensureSession();

  const exchange = providedExchange || getExchangeForSymbol(symbol);
  const tradingsymbol = await resolveTradingsymbol(symbol, exchange);

  const transactionType = (side || "BUY").toUpperCase() === "BUY" ? "BUY" : "SELL";
  const kiteOrderType = mapOrderType(orderType);
  const kiteProduct = mapProductType(productType);

  const orderParams = {
    tradingsymbol,
    exchange,
    transaction_type: transactionType,
    order_type: kiteOrderType,
    quantity: String(qty),
    product: kiteProduct,
    validity: "DAY",
    tag,
  };

  // Price for LIMIT orders
  if (kiteOrderType === "LIMIT" || kiteOrderType === "SL") {
    orderParams.price = String(price || "0");
  }

  // Trigger price for SL / SL-M orders
  if (kiteOrderType === "SL" || kiteOrderType === "SL-M") {
    orderParams.trigger_price = String(triggerPrice || "0");
  }

  // Automatic market protection for MARKET / SL-M orders
  if (kiteOrderType === "MARKET" || kiteOrderType === "SL-M") {
    orderParams.market_protection = "-1";
  }

  logger.order("Placing Zerodha order", orderParams);

  try {
    const response = await kiteRequest("/orders/regular", {
      method: "POST",
      body: orderParams,
    });

    logger.order("Zerodha order response", response);

    if (response.status === "success" && response.data?.order_id) {
      const orderId = response.data.order_id;
      let finalStatus = "PENDING";
      let rejectionReason = "";

      // Poll up to 5 times (500ms delay) to check execution status from exchange
      for (let i = 0; i < 5; i++) {
        await new Promise((r) => setTimeout(r, 500));
        try {
          const hist = await kiteRequest(`/orders/${orderId}`);
          const entries = Array.isArray(hist.data) ? hist.data : [hist.data];
          const latest = entries[entries.length - 1]; // newest entry
          if (latest && latest.status) {
            finalStatus = latest.status.toUpperCase();
            if (finalStatus === "REJECTED") {
              rejectionReason = latest.status_message || latest.status_message_raw || "Order rejected";
              break;
            }
            if (finalStatus === "COMPLETE") {
              break;
            }
          }
        } catch (pollErr) {
          logger.warn(`Order status poll ${i + 1} failed: ${pollErr.message}`);
        }
      }

      logger.order(`Zerodha Order ${orderId} final status: ${finalStatus}`, { rejectionReason });

      if (finalStatus === "REJECTED") {
        return {
          success: false,
          orderId,
          message: `Order rejected by exchange: ${rejectionReason}`,
          raw: response,
        };
      }

      return {
        success: true,
        orderId,
        message: `Order ${finalStatus === "PENDING" ? "placed (status pending)" : "filled"}`,
        status: finalStatus,
        raw: response,
      };
    }

    return {
      success: false,
      message: response.message || "Order placement failed — no orderId",
      raw: response,
    };
  } catch (error) {
    logger.error("Place Zerodha order failed", { message: error.message, params: orderParams });
    throw error;
  }
}

// ── Exit Position (MARKET Order) ────────────────────────────────────────────

async function exitOrder({ symbol, qty, side }) {
  // To exit a BUY position, we SELL. To exit a SELL position, we BUY.
  const exitSide = side === "SELL" ? "BUY" : "SELL";

  return placeOrder({
    symbol,
    qty,
    side: exitSide,
    orderType: "MARKET",
    productType: "INTRADAY",
    exchange: getExchangeForSymbol(symbol),
  });
}

// ── Cancel Order ───────────────────────────────────────────────────────────

async function cancelOrder({ orderId, variety = "regular" }) {
  ensureSession();

  logger.order("Cancelling Zerodha order", { orderId, variety });

  try {
    const response = await kiteRequest(`/orders/${variety}/${orderId}`, {
      method: "DELETE",
    });

    logger.order("Cancel Zerodha response", response);

    return {
      success: true,
      message: "Order cancelled",
      orderId: response.data?.order_id || orderId,
      raw: response,
    };
  } catch (error) {
    logger.error("Cancel Zerodha order failed", { message: error.message, orderId });
    throw error;
  }
}

// ── Order Book ─────────────────────────────────────────────────────────────

async function getOrderBook() {
  ensureSession();

  try {
    const response = await kiteRequest("/orders");
    const orders = Array.isArray(response.data) ? response.data : [];

    return {
      success: true,
      orders,
      raw: response,
    };
  } catch (error) {
    logger.error("Get Zerodha order book failed", { message: error.message });
    throw error;
  }
}

// ── Single Order Status / History ──────────────────────────────────────────

async function getOrderStatus(orderId) {
  ensureSession();

  try {
    const response = await kiteRequest(`/orders/${orderId}`);
    const history = Array.isArray(response.data) ? response.data : [response.data];

    if (history.length === 0) {
      return { success: false, message: "Order not found" };
    }

    return {
      success: true,
      order: history[history.length - 1],
      history,
    };
  } catch (error) {
    logger.error("Get Zerodha order status failed", { message: error.message, orderId });
    throw error;
  }
}

// ── Positions ──────────────────────────────────────────────────────────────

async function getPositions() {
  ensureSession();

  try {
    const response = await kiteRequest("/portfolio/positions");
    const netPositions = response.data?.net || [];
    const dayPositions = response.data?.day || [];

    return {
      success: true,
      positions: netPositions,
      dayPositions,
      raw: response.data,
    };
  } catch (error) {
    logger.error("Get Zerodha positions failed", { message: error.message });
    throw error;
  }
}

// ── Trade Book ─────────────────────────────────────────────────────────────

async function getTradeBook() {
  ensureSession();

  try {
    const response = await kiteRequest("/trades");
    const trades = Array.isArray(response.data) ? response.data : [];

    return {
      success: true,
      trades,
      raw: response,
    };
  } catch (error) {
    logger.error("Get Zerodha trade book failed", { message: error.message });
    throw error;
  }
}

module.exports = {
  login,
  logout,
  getStatus,
  getSessionCredentials,
  getFunds,
  ensureSession,
  placeOrder,
  exitOrder,
  cancelOrder,
  getOrderBook,
  getOrderStatus,
  getPositions,
  getTradeBook,
};
