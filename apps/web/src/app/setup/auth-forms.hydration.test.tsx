import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { act, type ReactNode } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { SESSION_QUERY_KEY } from "@/lib/auth/use-session";
import { messagesFor } from "@/lib/i18n";
import { LocaleProvider } from "@/lib/i18n/context";
import { RotateForm } from "../change-password/rotate-form";
import { LoginForm } from "../login/login-form";
import { SetupForm } from "./setup-form";

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", async (original) => ({
	...(await original<typeof import("@/lib/api")>()),
	apiFetch,
}));
vi.mock("next/navigation", () => ({
	useSearchParams: () => new URLSearchParams(),
}));
const assign = vi.fn();
Object.defineProperty(window, "location", {
	configurable: true,
	value: { assign, href: "http://localhost:3100/setup" },
});

const locale = { locale: "en", messages: messagesFor("en") } as const;
const session = {
	mode: "users",
	configured: true,
	authenticated: false,
	loginKind: "password-form",
};
function serverPage(element: ReactNode, knownSession = false) {
	const container = document.createElement("div");
	const clients: QueryClient[] = [];
	let root: ReturnType<typeof hydrateRoot> | undefined;
	const tree = () => {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false, staleTime: Infinity } },
		});
		if (knownSession) client.setQueryData(SESSION_QUERY_KEY, session);
		clients.push(client);
		return (
			<LocaleProvider {...locale}>
				<QueryClientProvider client={client}>{element}</QueryClientProvider>
			</LocaleProvider>
		);
	};
	container.innerHTML = renderToString(tree());
	document.body.append(container);
	return {
		container,
		async hydrate() {
			const onRecoverableError = vi.fn();
			await act(async () => {
				root = hydrateRoot(container, tree(), { onRecoverableError });
			});
			expect(onRecoverableError).not.toHaveBeenCalled();
		},
		async close() {
			await act(async () => root?.unmount());
			container.remove();
			for (const client of clients) client.clear();
		},
	};
}
afterEach(() => {
	apiFetch.mockReset();
	assign.mockReset();
});

const password = "synthetic-password";
const email = "operator@example.test";
const forms: {
	name: string;
	element: ReactNode;
	path: string;
	body: Record<string, string>;
}[] = [
	{
		name: "setup",
		element: <SetupForm />,
		path: "/api/auth/setup",
		body: { code: "fixture", email, displayName: "Example", password },
	},
	{
		name: "login",
		element: <LoginForm />,
		path: "/api/auth/login",
		body: { email, password },
	},
	{
		name: "password change",
		element: <RotateForm />,
		path: "/api/account/password",
		body: { currentPassword: "old-password", newPassword: password },
	},
];

it.each(
	forms,
)("blocks native $name input and submission until hydration, then posts once", async ({
	element,
	path,
	body,
}) => {
	apiFetch.mockResolvedValue({ ok: true });
	const user = userEvent.setup();
	const page = serverPage(element, true);
	try {
		const form = page.container.querySelector("form");
		const inputs = Array.from(page.container.querySelectorAll("input"));
		const submit = page.container.querySelector("button");
		if (!form || !inputs[0] || !submit)
			throw new Error("Missing server-rendered controls");
		const nativeSubmit = vi.fn((event: Event) => event.preventDefault());
		form.addEventListener("submit", nativeSubmit);
		// The browser can paint and accept input long before client JS loads.
		await user.type(inputs[0], "early");
		submit.click();
		expect(inputs[0]).toHaveValue("");
		expect(nativeSubmit).not.toHaveBeenCalled();
		expect(form.method).toBe("post");
		for (const control of [...inputs, submit]) expect(control).toBeDisabled();
		form.removeEventListener("submit", nativeSubmit);
		await page.hydrate();
		const values: Record<string, string> = {
			...body,
			confirmPassword: password,
		};
		for (const input of inputs) {
			expect(input).toBeEnabled();
			const value = values[input.name];
			if (!value) throw new Error("Missing fixture field");
			await user.type(input, value);
		}
		expect(submit).toBeEnabled();
		await user.click(submit);
		await waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
		expect(apiFetch).toHaveBeenCalledTimes(1);
		expect(apiFetch).toHaveBeenCalledWith(path, {
			method: "POST",
			body: JSON.stringify(body),
		});
	} finally {
		await page.close();
	}
});

it("waits for the login mode and offers a retry when the session lookup fails", async () => {
	const lookup = Promise.withResolvers<never>();
	apiFetch
		.mockReturnValueOnce(lookup.promise)
		.mockResolvedValueOnce(session)
		.mockResolvedValueOnce({ ok: true });
	const page = serverPage(<LoginForm />);
	try {
		expect(screen.getByRole("status")).toBeInTheDocument();
		expect(page.container.querySelector("form")).toBeNull();
		await page.hydrate();
		expect(page.container.querySelector("input")).toBeNull();
		lookup.reject(new Error("fixture"));
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Request failed",
		);
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		await userEvent.type(await screen.findByLabelText("Email"), email);
		await userEvent.type(
			screen.getByLabelText("Password"),
			`${password}{Enter}`,
		);
		await waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
		expect(apiFetch).toHaveBeenLastCalledWith("/api/auth/login", {
			method: "POST",
			body: JSON.stringify({ email, password }),
		});
	} finally {
		await page.close();
	}
});
