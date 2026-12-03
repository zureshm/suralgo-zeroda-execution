const brokerService = require("../services/brokerService");
const logger = require("../utils/logger");

// POST /auth/login
async function login(req, res) {
  try {
    const { apiKey, apiSecret, requestToken, accessToken, userId } = req.body || {};

    const result = await brokerService.login({ apiKey, apiSecret, requestToken, accessToken, userId });

    // After login, try to fetch funds to return with login response
    let funds = null;
    try {
      funds = await brokerService.getFunds();
    } catch (fundsErr) {
      logger.warn("Failed to fetch funds after Zerodha login", { message: fundsErr.message });
    }

    res.json({
      ...result,
      funds: funds || null,
    });
  } catch (error) {
    logger.error("Auth login endpoint failed", { message: error.message });
    res.status(500).json({
      success: false,
      message: "Broker login failed: " + error.message,
    });
  }
}

// POST /auth/logout
async function logout(req, res) {
  try {
    const result = await brokerService.logout();
    res.json(result);
  } catch (error) {
    logger.error("Auth logout endpoint failed", { message: error.message });
    res.status(500).json({
      success: false,
      message: "Broker logout failed: " + error.message,
    });
  }
}

// GET /auth/funds
async function funds(req, res) {
  try {
    const result = await brokerService.getFunds();
    res.json(result);
  } catch (error) {
    logger.error("Auth funds endpoint failed", { message: error.message });
    res.status(500).json({
      success: false,
      message: "Failed to fetch account funds: " + error.message,
    });
  }
}

// GET /auth/status
function status(req, res) {
  const result = brokerService.getStatus();
  res.json(result);
}

// GET /auth/session
// Exposes the live Kite access token to internal services (zeroda-feed).
// Guarded: loopback-only by default; if INTERNAL_SESSION_TOKEN is set,
// requests must also pass it via the x-internal-token header.
function session(req, res) {
  const ip = req.socket.remoteAddress || "";
  const isLoopback =
    ip === "127.0.0.1" ||
    ip === "::1" ||
    ip === "::ffff:127.0.0.1" ||
    ip.endsWith("127.0.0.1");

  const requiredToken = process.env.INTERNAL_SESSION_TOKEN;
  if (requiredToken) {
    if (req.get("x-internal-token") !== requiredToken) {
      return res.status(401).json({ success: false, message: "unauthorized" });
    }
  } else if (!isLoopback) {
    return res.status(403).json({ success: false, message: "loopback only" });
  }

  res.json(brokerService.getSessionCredentials());
}

module.exports = {
  login,
  logout,
  status,
  funds,
  session,
};
