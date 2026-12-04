/* MMM-RobinMirror: reports whether the mirror page loaded cleanly, so RobinMirror can roll back
 * an update or a settings change that breaks the display. It has no visible output.
 * RobinMirror places it first in config.js so it can see errors from the modules loaded after it. */
(function () {
	const errors = [];
	// Expected while the mirror restarts after a change; not a sign of a broken module.
	const IGNORE = [/^MagicMirror not reachable/];
	const add = (msg) => {
		msg = String(msg);
		if (IGNORE.some((re) => re.test(msg))) return;
		if (errors.length < 20) errors.push(msg.slice(0, 500));
	};
	const originalError = Log.error;
	Log.error = function (...args) {
		add(args.map((a) => (a && a.message) || a).join(" "));
		return originalError.apply(this, args);
	};
	window.addEventListener("error", (e) => {
		// Resource load errors (img/script) have no message; MagicMirror² logs failed module scripts itself.
		if (e.message) add(`${e.message} (${e.filename || "page"}:${e.lineno || 0})`);
	});
	window.addEventListener("unhandledrejection", (e) => add(`Unhandled promise rejection: ${(e.reason && e.reason.message) || e.reason}`));
	window.__robinMirrorErrors = errors;
})();

Module.register("MMM-RobinMirror", {
	defaults: { reportDelayMs: 5000 },

	notificationReceived(notification) {
		if (notification !== "DOM_OBJECTS_CREATED") return;
		setTimeout(() => this.report(), this.config.reportDelayMs);
	},

	report() {
		const errors = window.__robinMirrorErrors || [];
		this.sendSocketNotification("RM_HEALTH_REPORT", {
			errors: errors.slice(),
			modules: MM.getModules().map((m) => m.name),
			userAgent: navigator.userAgent
		});
	},

	getDom() {
		return document.createElement("div");
	}
});
