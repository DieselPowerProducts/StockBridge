const { scheduleNightlyChecks } = require("../../server/services/productDiscontinuation.service");

module.exports = async function handler(req, res) {
  if (req.method !== "GET") return res.status(405).json({ message: "Method not allowed." });
  const secret = process.env.CRON_SECRET;
  if (!secret) return res.status(500).json({ message: "Missing CRON_SECRET configuration." });
  if ((req.headers.authorization || req.headers.Authorization) !== `Bearer ${secret}`) {
    return res.status(401).json({ message: "Unauthorized." });
  }

  try {
    res.status(200).json(await scheduleNightlyChecks());
  } catch (error) {
    console.error("Nightly discontinuation checks failed.", error);
    res.status(500).json({ message: "Unable to schedule discontinuation checks." });
  }
};
