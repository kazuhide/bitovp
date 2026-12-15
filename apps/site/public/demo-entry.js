// The static document cannot see URL fragments. Check before its first paint.
if (window.location.hash.startsWith("#/demo"))
	document.documentElement.dataset.demoEntry = "";
