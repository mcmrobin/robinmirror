/* Starting layout for a new RobinMirror install. Change it from the control panel. */
let config = {
	address: "localhost",
	port: 8080,
	basePath: "/",
	ipWhitelist: ["127.0.0.1", "::ffff:127.0.0.1", "::1"],
	language: "en",
	locale: "en-US",
	timeFormat: 12,
	units: "imperial",
	reloadAfterServerRestart: true,
	checkServerInterval: 5000,

	modules: [
		{ module: "MMM-RobinMirror" },
		{ module: "alert" },
		{ module: "clock", position: "top_left" },
		{ module: "compliments", position: "lower_third" }
	]
};

/*************** DO NOT EDIT THE LINE BELOW ***************/
if (typeof module !== "undefined") { module.exports = config; }
