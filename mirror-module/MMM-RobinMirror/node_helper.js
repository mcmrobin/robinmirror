const NodeHelper = require("node_helper");

/* Keeps the latest report from each display and serves it at /robinmirror/health (local requests only). */
module.exports = NodeHelper.create({
	start() {
		this.startedAt = Date.now();
		this.lastReport = null;
		this.expressApp.get("/robinmirror/health", (req, res) => {
			const ip = req.socket.remoteAddress || "";
			if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(ip)) return res.status(403).end();
			res.json({ serverStartedAt: this.startedAt, report: this.lastReport });
		});
	},

	socketNotificationReceived(notification, payload) {
		if (notification !== "RM_HEALTH_REPORT") return;
		this.lastReport = { ...payload, receivedAt: Date.now() };
	}
});
