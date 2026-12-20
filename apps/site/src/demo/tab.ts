/** The shared clients can use the Storage API but cannot touch the host site's keys. */
export const TAB_PREFIX = "bitovp.pages-demo.ui:";
let closed = false;

export function demoTab(): Storage {
	const storage = window.sessionStorage;
	const keys = () =>
		Object.keys(storage)
			.filter((key) => key.startsWith(TAB_PREFIX))
			.map((key) => key.slice(TAB_PREFIX.length));
	const api: Storage = {
		get length() {
			return keys().length;
		},
		key: (index) => keys()[index] ?? null,
		getItem: (key) => storage.getItem(TAB_PREFIX + key),
		setItem(key, value) {
			if (!closed) storage.setItem(TAB_PREFIX + key, value);
		},
		removeItem: (key) => storage.removeItem(TAB_PREFIX + key),
		clear() {
			for (const key of keys()) storage.removeItem(TAB_PREFIX + key);
		},
	};
	// The shared table resize hook also enumerates its own saved column names.
	return new Proxy(api, {
		ownKeys: keys,
		getOwnPropertyDescriptor: () => ({ configurable: true, enumerable: true }),
	});
}

export function clearTabBeforeReload() {
	closed = true;
	try {
		demoTab().clear();
	} catch {
		/* Storage may be unavailable. */
	}
}
