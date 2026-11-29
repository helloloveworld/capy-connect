window.__ModuleLoader__.load({
	id: "capy-connect",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		// 最早期标记：证明模块 factory 被执行
		try {
			window.__capyConnectLoaded = (window.__capyConnectLoaded || 0) + 1;
			console.log("[capy-connect] factory executed, count=" + window.__capyConnectLoaded);
		} catch {}

		let react = require("react");

		const name = "capy-connect";
		const inject = ["slots"];

		const SECTION_ID = "capy-connect-settings";
		const BASE = "/plugins/capy-connect";

		const CSS = `
.cpy-wrap{display:flex;flex-direction:column;gap:14px;padding:4px 0}
.cpy-row{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:42px;padding:6px 2px;border-bottom:0.5px solid var(--dsw-alias-border-l2)}
.cpy-row:last-of-type{border-bottom:0}
.cpy-label{color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px;flex:none}
.cpy-value{color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px;text-align:right;word-break:break-all;display:inline-flex;align-items:center;gap:6px;justify-content:flex-end}
.cpy-dot{width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-label-tertiary);flex:none}
.cpy-dot[data-tone=good]{background:var(--dsw-alias-state-success-primary)}
.cpy-dot[data-tone=bad]{background:var(--dsw-alias-state-error-primary)}
.cpy-dot[data-tone=warn]{background:var(--dsw-alias-state-warn-primary)}
.cpy-actions{display:flex;flex-wrap:wrap;gap:8px;padding-top:6px}
.cpy-btn{border:0.5px solid var(--dsw-alias-border-l4);border-radius:8px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);cursor:pointer;font:inherit;font-size:13px;line-height:20px;padding:6px 14px}
.cpy-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.cpy-btn:disabled{opacity:.5;cursor:default}
.cpy-btn[data-primary]{background:var(--dsw-alias-state-business-primary);border-color:transparent;color:var(--dsw-alias-label-primary-foreground)}
.cpy-note{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.cpy-note[data-tone=bad]{color:var(--dsw-alias-state-error-primary)}
.cpy-code{font-family:var(--ds-font-family-code);font-size:12px;background:var(--dsw-alias-bg-module-platform);border-radius:4px;padding:2px 6px;word-break:break-all}
.cpy-field{display:flex;flex-direction:column;gap:6px;padding:6px 0}
.cpy-input{border:0.5px solid var(--dsw-alias-border-l4);border-radius:8px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;height:36px;padding:0 12px;outline:none;box-sizing:border-box;width:100%}
.cpy-input:focus{border-color:var(--dsw-alias-state-business-primary)}
.cpy-pending{display:flex;flex-direction:column;gap:6px;padding:12px;border-radius:8px;background:var(--dsw-alias-state-warn-tertiary);font-size:13px;line-height:20px}
`;

		function ensureStyle() {
			if (typeof document === "undefined") return;
			if (document.getElementById("capy-connect-style")) return;
			const el = document.createElement("style");
			el.id = "capy-connect-style";
			el.textContent = CSS;
			document.head.appendChild(el);
		}

		async function getStatus(signal) {
			const res = await fetch(BASE + "/status", {
				headers: { accept: "application/json" },
				signal,
			});
			if (!res.ok) throw new Error(`status ${res.status}`);
			return res.json();
		}

		async function post(path, body) {
			const res = await fetch(BASE + path, {
				method: "POST",
				headers: { "content-type": "application/json", accept: "application/json" },
				body: JSON.stringify(body || {}),
			});
			const text = await res.text();
			let data = null;
			try {
				data = JSON.parse(text);
			} catch {
				data = { message: text.slice(0, 200) };
			}
			if (!res.ok) throw new Error((data && data.error) || (data && data.message) || `HTTP ${res.status}`);
			return data;
		}

		function InfoRow(props) {
			return react.createElement(
				"div",
				{ className: "cpy-row" },
				react.createElement("span", { className: "cpy-label" }, props.label),
				react.createElement(
					"span",
					{ className: "cpy-value" },
					props.tone ? react.createElement("span", { className: "cpy-dot", "data-tone": props.tone }) : null,
					String(props.value == null ? "—" : props.value),
				),
			);
		}

		function CapyCard() {
			const [st, setSt] = react.useState(null);
			const [err, setErr] = react.useState("");
			const [busy, setBusy] = react.useState("");
			const [msg, setMsg] = react.useState("");
			const [keyDraft, setKeyDraft] = react.useState("");
			const [wsDraft, setWsDraft] = react.useState("");

			const load = react.useCallback(async (signal) => {
				try {
					const data = await getStatus(signal);
					setSt(data);
					setErr("");
					setWsDraft((prev) => (prev === "" ? (data.workspaceRoot || "") : prev));
				} catch (e) {
					if (e && e.name === "AbortError") return;
					setErr(e && e.message ? e.message : String(e));
				}
			}, []);

			react.useEffect(() => {
				ensureStyle();
				const ctrl = new AbortController();
				load(ctrl.signal);
				const timer = setInterval(() => load(ctrl.signal), 8000);
				return () => {
					ctrl.abort();
					clearInterval(timer);
				};
			}, [load]);

			const run = async (key, fn) => {
				setBusy(key);
				setMsg("");
				try {
					const out = await fn();
					if (out && out.message) setMsg(out.message);
					await load();
				} catch (e) {
					setErr(e && e.message ? e.message : String(e));
				} finally {
					setBusy("");
				}
			};

			const connOn = !!(st && st.connEnabled);
			const gwOk = !!(st && st.gatewayOk);
			const devOn = !!(st && st.deviceOnline);
			const keySet = !!(st && st.apiKeySet);
			const pairing = st && st.pairing;

			const rows = [
				{ label: "连接", value: connOn ? "已开启" : "已关闭", tone: connOn ? "good" : "warn" },
				{ label: "网关", value: gwOk ? "运行中" : "未运行", tone: gwOk ? "good" : "bad" },
				{ label: "设备", value: devOn ? "在线" : "离线", tone: devOn ? "good" : "bad" },
				{ label: "API Key", value: keySet ? "已配置" : "未配置", tone: keySet ? "good" : "bad" },
				{ label: "工作区", value: (st && st.workspaceRoot) || "—" },
				{ label: "模型数", value: st && st.modelCount != null ? st.modelCount + " 个" : "—" },
			];

			const children = [
				err ? react.createElement("div", { className: "cpy-note", "data-tone": "bad" }, err) : null,
				msg ? react.createElement("div", { className: "cpy-note" }, msg) : null,
			];

			for (let i = 0; i < rows.length; i++) {
				children.push(react.createElement(InfoRow, { key: "r" + i, label: rows[i].label, value: rows[i].value, tone: rows[i].tone }));
			}

			if (pairing && pairing.state === "waiting") {
				children.push(
					react.createElement(
						"div",
						{ className: "cpy-pending", key: "pairing" },
						react.createElement("div", null, "等待授权，验证码：" + (pairing.userCode || "")),
						pairing.url
							? react.createElement(
									"div",
									{ className: "cpy-note" },
									"打开 ",
									react.createElement("span", { className: "cpy-code" }, pairing.url),
									" 完成授权",
								)
							: null,
					),
				);
			}

			children.push(
				react.createElement(
					"div",
					{ className: "cpy-field", key: "wsfield" },
					react.createElement("span", { className: "cpy-label" }, "工作区路径"),
					react.createElement("input", {
						className: "cpy-input",
						type: "text",
						placeholder: "工作区绝对路径",
						value: wsDraft,
						onChange: (e) => setWsDraft(e.target.value),
					}),
					react.createElement(
						"button",
						{
							className: "cpy-btn",
							style: { alignSelf: "flex-start", marginTop: "6px" },
							disabled: !!busy || !wsDraft.trim() || wsDraft.trim() === (st && st.workspaceRoot),
							onClick: () =>
								run("ws", async () => {
									const v = wsDraft.trim();
									if (!v) throw new Error("路径不能为空");
									await post("/config", { workspaceRoot: v });
									return { message: "工作区已更新为 " + v };
								}),
						},
						busy === "ws" ? "保存中…" : "保存工作区",
					),
				),
			);

			children.push(
				react.createElement(
					"div",
					{ className: "cpy-field", key: "keyfield" },
					react.createElement("span", { className: "cpy-label" }, "更新 API Key"),
					react.createElement("input", {
						className: "cpy-input",
						type: "password",
						autoComplete: "off",
						placeholder: keySet ? "已配置，留空则不修改" : "capy_...",
						value: keyDraft,
						onChange: (e) => setKeyDraft(e.target.value),
					}),
				),
			);

			children.push(
				react.createElement(
					"div",
					{ className: "cpy-actions", key: "actions" },
					react.createElement(
						"button",
						{
							className: "cpy-btn",
							"data-primary": "",
							disabled: !!busy,
							onClick: () =>
								run("toggle", async () => {
									const next = !connOn;
									const out = await post("/toggle", { enabled: next });
									return { message: next ? "已开启连接" : "已关闭连接" };
								}),
						},
						busy === "toggle" ? "处理中…" : connOn ? "关闭连接" : "开启连接",
					),
					react.createElement(
						"button",
						{
							className: "cpy-btn",
							disabled: !!busy,
							onClick: () =>
								run("heal", async () => {
									const out = await post("/heal");
									return { message: (out && out.message) || "已检测" };
								}),
						},
						busy === "heal" ? "检测中…" : "检测与修复",
					),
					react.createElement(
						"button",
						{
							className: "cpy-btn",
							disabled: !!busy,
							onClick: () =>
								run("pair", async () => {
									const out = await post("/pair");
									return { message: (out && out.message) || "请打开授权链接" };
								}),
						},
						busy === "pair" ? "准备中…" : "重新配对设备",
					),
					react.createElement(
						"button",
						{
							className: "cpy-btn",
							disabled: !!busy || !keyDraft.trim(),
							onClick: () =>
								run("key", async () => {
									const v = keyDraft.trim();
									if (!v) throw new Error("API Key 不能为空");
									await post("/config", { apiKey: v });
									setKeyDraft("");
									return { message: "API Key 已保存" };
								}),
						},
						busy === "key" ? "保存中…" : "保存 Key",
					),
				),
			);

			children.push(
				react.createElement(
					"div",
					{ className: "cpy-note", key: "foot" },
					"配置保存在 ",
					react.createElement("span", { className: "cpy-code" }, "~/.dsh/capy-connect/config.json"),
					"（权限 600），不会写进插件目录。",
				),
			);

			return react.createElement("div", { className: "cpy-wrap" }, children);
		}

		function apply(ctx) {
			// 和 dsh-connect-doubao 一致：直接 ctx.slots.inject(...)，不要再包 ctx.effect
			// （ctx.effect 会把返回的 disposer 立刻执行掉，等于注册完马上注销）
			const seats = [
				{ name: "plugins.bundle.config", key: "capy-connect" },
				{ name: "settings.section", id: "capy-connect-settings", order: 36, label: "Capy 连接" },
			];

			for (const seat of seats) {
				try {
					ctx.slots.inject(seat.name, () => {
						const spec = { name: seat.name, inject: () => ({}) };
						if (seat.key !== undefined) spec.key = seat.key;
						if (seat.id !== undefined) spec.id = seat.id;
						if (seat.order !== undefined) spec.order = seat.order;
						if (seat.label !== undefined) spec.label = () => seat.label;
						return ctx.slots.register(spec, CapyCard);
					});
				} catch (error) {
					console.error("[capy-connect] " + seat.name + " failed:", error && error.message ? error.message : error);
				}
			}
		}

		exports.apply = apply;
		exports.inject = inject;
		exports.name = name;
		return module.exports;
	},
});
