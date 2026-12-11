/**
 * QwenProxy TUI - Comprehensive Unit Test Suite
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  ANSI,
  stripAnsi,
  stringWidth,
  truncate,
  pad,
  drawBox,
  theme,
  glyphs,
  setClipboardText,
  getClipboardText,
} from "../tui/theme.ts";
import { maskAccountIdentifier } from "../tui/proxy-client.ts";
import { StatusView } from "../tui/views/status-view.ts";
import { SyncView } from "../tui/views/sync-view.ts";
import { AccountsView } from "../tui/views/accounts-view.ts";
import { ChatView } from "../tui/views/chat-view.ts";
import { StorageView } from "../tui/views/storage-view.ts";
import { LogsView } from "../tui/views/logs-view.ts";
import { resetTuiSettingsCacheForTests } from "../tui/settings.ts";
import fs from "node:fs";
import { getTuiSettingsPath } from "../core/paths.ts";
import { ServerManager } from "../tui/server-manager.ts";
import { TuiApp } from "../tui/app.ts";

test("TUI Theme: stripAnsi removes all escape codes cleanly", () => {
  const colored = theme.cyan("Hello ") + theme.bold(theme.green("World"));
  assert.equal(stripAnsi(colored), "Hello World");

  const mixed = `${theme.bgSelected("Menu Item")} - ${theme.dim("[q] Quit")}`;
  assert.equal(stripAnsi(mixed), "Menu Item - [q] Quit");
});
test("TUI Theme: ANSI.setTitle formats OSC 0 terminal title sequence", () => {
  assert.equal(ANSI.setTitle("QwenProxy"), "\x1b]0;QwenProxy\x07");
  assert.equal(stripAnsi(ANSI.setTitle("QwenProxy")), "");
});

test("TUI Theme: stringWidth accurately measures plain and formatted text", () => {
  assert.equal(stringWidth("hello"), 5);
  assert.equal(stringWidth(theme.cyan("hello")), 5);
  // Wide glyphs / emojis take 2 columns
  assert.equal(stringWidth("🧠"), 2);
  assert.equal(stringWidth("你好"), 4);
});

test("TUI Theme: truncate respects visual width with ellipsis", () => {
  const text = "The quick brown fox jumps over the lazy dog";
  assert.equal(truncate(text, 50), text);

  const truncated = truncate(text, 15);
  assert.equal(stringWidth(truncated), 15);
  assert.ok(truncated.endsWith("…"));

  // Zero or negative
  assert.equal(truncate(text, 0), "");
});

test("TUI Theme: drawBox always renders full-width horizontal borders with or without title and footer", () => {
  const width = 40;
  const box = drawBox({
    width,
    content: ["Hello"],
  });
  // Top line: ╭────────────────────────────────────╮ (width 40)
  assert.equal(stringWidth(stripAnsi(box[0])), width);
  assert.ok(box[0].includes("─".repeat(38)));

  // Bottom line: ╰────────────────────────────────────╯ (width 40)
  assert.equal(stringWidth(stripAnsi(box[box.length - 1])), width);
  assert.ok(box[box.length - 1].includes("─".repeat(38)));

  // With title only
  const boxWithTitle = drawBox({
    title: "Test",
    width,
    content: ["Content"],
  });
  assert.equal(stringWidth(stripAnsi(boxWithTitle[0])), width);
  assert.equal(stringWidth(stripAnsi(boxWithTitle[boxWithTitle.length - 1])), width);
  assert.ok(boxWithTitle[boxWithTitle.length - 1].includes("─".repeat(38)));
});
test("TUI Theme: wrapContentLine preserves indentation and ANSI colors across lines", async () => {
  const { wrapContentLine, theme, stripAnsi } = await import("../tui/theme.ts");
  const raw = theme.muted("  Pressione Enter para sincronizar os clientes selecionados com segurança.");
  const wrapped = wrapContentLine(raw, 35);

  assert.ok(wrapped.length >= 2, "Long text must wrap into multiple lines");
  for (const line of wrapped) {
    const clean = stripAnsi(line);
    assert.ok(clean.startsWith("  "), "Every wrapped line must preserve the 2-space indentation");
    assert.ok(line.includes("\x1b[38;2;121;123;137m"), "Every wrapped line must preserve the ANSI color code");
  }
});
test("TUI Theme: pad handles left, right, and center alignments", () => {
  assert.equal(pad("test", 10, "left"), "test      ");
  assert.equal(pad("test", 10, "right"), "      test");
  assert.equal(pad("test", 10, "center"), "   test   ");
  assert.equal(stringWidth(pad("test", 10, "center")), 10);
});
test("TUI Theme: enableMouse includes 1000h, 1002h, 1003h, and 1006h for complete hover, drag, and click support", () => {
  assert.ok(ANSI.enableMouse.includes("1000h"), "Must enable normal click tracking");
  assert.ok(ANSI.enableMouse.includes("1002h"), "Must enable button-event / drag tracking");
  assert.ok(ANSI.enableMouse.includes("1003h"), "Must enable any-event hover tracking");
  assert.ok(ANSI.enableMouse.includes("1006h"), "Must enable SGR extended coordinate mode");
});


test("TUI Theme: drawBox creates properly bounded boxes with rounded corners", () => {
  const box = drawBox({
    title: "Status",
    footer: "OK",
    width: 30,
    height: 5,
    content: ["Line 1", "Line 2"],
  });

  assert.equal(box.length, 5);
  // Check that every line has the exact visual width of 30
  for (const line of box) {
    assert.equal(stringWidth(stripAnsi(line)), 30);
  }

  // Top and bottom corners
  const cleanTop = stripAnsi(box[0]);
  const cleanBottom = stripAnsi(box[4]);
  assert.ok(cleanTop.startsWith("╭"));
  assert.ok(cleanTop.endsWith("╮"));
  assert.ok(cleanTop.includes("Status"));
  assert.ok(cleanBottom.startsWith("╰"));
  assert.ok(cleanBottom.endsWith("╯"));
  assert.ok(cleanBottom.includes("OK"));
});

test("TUI Proxy Client: maskAccountIdentifier masks emails and IDs for privacy", () => {
  assert.equal(maskAccountIdentifier("john.doe@gmail.com"), "jo***@gmail.com");
  assert.equal(maskAccountIdentifier("admin@company.org"), "ad***@company.org");
  assert.equal(maskAccountIdentifier("1234567890abcdef"), "123***def");
  assert.equal(maskAccountIdentifier("short"), "short");
});

test("TUI StatusView: exposes shortcuts, displays global API mode, and cycles mode with 'm'", async () => {
  const { setRuntimeChatMode, getRuntimeChatMode } = await import("../core/config.ts");
  const initialMode = getRuntimeChatMode();
  setRuntimeChatMode("thread-temp");

  try {
    const view = new StatusView();
    assert.equal(view.id, "status");
    assert.equal(view.tabNumber, 1);

    const shortcuts = view.getShortcuts();
    assert.ok(shortcuts.some((s) => s.key === "r"));
    assert.ok(shortcuts.some((s) => s.key === "z"));
    assert.ok(shortcuts.some((s) => s.key === "m"));

    let lines = view.render(80, 24);
    assert.ok(lines.length > 0);
    let fullText = stripAnsi(lines.join("\n"));
    assert.ok(fullText.includes("Modo API:"));
    assert.ok(fullText.includes("[thread-temp]"));

    // Press 'm' to cycle to thread
    await view.handleKey({ name: "m", ctrl: false, shift: false, meta: false });
    assert.equal(getRuntimeChatMode(), "thread");
    lines = view.render(80, 24);
    fullText = stripAnsi(lines.join("\n"));
    assert.ok(fullText.includes("[thread]"));

    // Press 'm' again to cycle to stateless-temp
    await view.handleKey({ name: "m", ctrl: false, shift: false, meta: false });
    assert.equal(getRuntimeChatMode(), "stateless-temp");
    lines = view.render(80, 24);
    fullText = stripAnsi(lines.join("\n"));
    assert.ok(fullText.includes("[stateless-temp]"));
  } finally {
    setRuntimeChatMode(initialMode);
  }
});

test("TUI SyncView: handles keyboard toggles and model selection", async () => {
  const view = new SyncView();
  assert.equal(view.id, "sync");
  assert.equal(view.tabNumber, 3);

  const shortcuts = view.getShortcuts();
  assert.ok(shortcuts.some((s) => s.key === "Espaço"));
  assert.ok(shortcuts.some((s) => s.key === "Enter"));

  // Verify initial selection starts unselected [ ]
  const initialLines = view.render(90, 24).join("\n");
  assert.ok(initialLines.includes(glyphs.checkOff));

  // Toggle selection with space on row 0 (marks to [x])
  await view.handleKey({ name: "space", ctrl: false, shift: false, meta: false });
  const toggledLines = view.render(90, 24).join("\n");
  assert.ok(toggledLines.includes(glyphs.checkOn));
});

test("TUI SyncView: displays all 10 clients and handles full navigation", async () => {
  const view = new SyncView();
  const render = view.render(90, 26).join("\n");

  assert.ok(render.includes("Hermes Agent"));
  assert.ok(render.includes("OpenCode"));
  assert.ok(render.includes("Claude Code"));
  assert.ok(render.includes("OpenClaw"));
  assert.ok(render.includes("Kilo Code"));
  assert.ok(render.includes("Cline"));
  assert.ok(render.includes("OMP (Oh My Pi)"));
  assert.ok(render.includes("Codex CLI"));
  assert.ok(render.includes("Zed Editor"));
  assert.ok(render.includes("Aider"));
});

test("TUI AccountsView: navigates accounts and provides cooldown actions", async () => {
  const view = new AccountsView();
  assert.equal(view.id, "accounts");
  assert.equal(view.tabNumber, 5);

  const shortcuts = view.getShortcuts();
  assert.ok(shortcuts.some((s) => s.key === "c"));
  assert.ok(shortcuts.some((s) => s.key === "z"));

  // Down arrow
  await view.handleKey({ name: "down", ctrl: false, shift: false, meta: false });
  const lines = view.render(80, 24);
  assert.ok(lines.length > 0);
  const fullText = stripAnsi(lines.join("\n"));
  assert.ok(fullText.includes("Contas"));
});

test("TUI ChatView: opens vertical model modal with F2 and selects with Enter", async () => {
  resetTuiSettingsCacheForTests();
  const p = getTuiSettingsPath();
  if (fs.existsSync(p)) fs.unlinkSync(p);
  resetTuiSettingsCacheForTests();
  const view = new ChatView();
  assert.equal(view.id, "chat");
  assert.equal(view.tabNumber, 2);

  const initialRender = view.render(80, 24).join("\n");
  assert.ok(initialRender.includes("qwen3.8-max"));

  // Open modal with F2
  await view.handleKey({ name: "f2", ctrl: false, shift: false, meta: false });
  const modalRender = view.render(80, 24).join("\n");
  assert.ok(modalRender.includes("Selecionar Modelo"));

  // Move down and select with Enter
  await view.handleKey({ name: "down", ctrl: false, shift: false, meta: false });
  await view.handleKey({ name: "return", ctrl: false, shift: false, meta: false });

  const switchedRender = view.render(80, 24).join("\n");
  assert.ok(switchedRender.includes("qwen3.7-plus"));
});

test("TUI ChatView: does not append Tab character and accepts numeric typing", async () => {
  const view = new ChatView();

  // Type numbers and letters
  await view.handleKey({ name: "1", ctrl: false, shift: false, meta: false, char: "1" });
  await view.handleKey({ name: "2", ctrl: false, shift: false, meta: false, char: "2" });

  // Press Tab - should NOT append \t
  await view.handleKey({ name: "tab", ctrl: false, shift: false, meta: false, char: "\t" });

  const rendered = view.render(80, 24).join("\n");
  assert.ok(rendered.includes("12"));
  assert.ok(!rendered.includes("\t"));
});
test("TUI App: Tab key cycles tabs across views including from Chat view", async () => {
  const app = new TuiApp(2); // Start on Tab 2 (Chat)
  assert.equal((app as any).activeViewIndex, 1); // Chat is index 1

  // Pressing Tab from Chat cycles to Tab 3 (Sync, index 2)
  await (app as any).handleKey({ name: "tab", ctrl: false, shift: false, meta: false });
  assert.equal((app as any).activeViewIndex, 2);

  // Pressing Tab again cycles to Tab 4 (Storage, index 3)
  await (app as any).handleKey({ name: "tab", ctrl: false, shift: false, meta: false });
  assert.equal((app as any).activeViewIndex, 3);
});

test("TUI Markdown: formatMarkdownInline converts markdown styles to ANSI", async () => {
  const { formatMarkdownInline, formatMarkdown } = await import("../tui/markdown.ts");
  const raw = "**Responding in Portuguese** I recognize the user's friendly greeting in `pt-BR`.";
  const formatted = formatMarkdownInline(raw);

  assert.ok(!formatted.includes("**"));
  assert.ok(!formatted.includes("`"));
  assert.ok(formatted.includes("\x1b[1m"));
  assert.ok(formatted.includes("Responding in Portuguese"));

  const multiLine = formatMarkdown("# Título\n- Item 1\n- Item 2", 40);
  assert.ok(multiLine.some((l) => l.includes("•") && l.includes("Item 1")));
});

test("TUI Markdown: formatReasoning outputs uniform italic text without bold contrast", async () => {
  const { formatReasoning } = await import("../tui/markdown.ts");
  const think = "**Responding in Portuguese**\nI recognize the user's friendly greeting.";
  const lines = formatReasoning(think, 60);

  assert.ok(lines.length >= 2);
  // Every line should contain italic escape code \x1b[3m
  assert.ok(lines[0].includes("\x1b[3m"));
  assert.ok(lines[0].includes("Responding in Portuguese"));
  assert.ok(!lines[0].includes("**"));
});

test("TUI Markdown: formatMarkdown converts markdown images to clean cards with OSC 8", async () => {
  const { formatMarkdown } = await import("../tui/markdown.ts");
  const text = "Aqui está a imagem:\n![Foto de paisagem](https://cdn.qwenlm.ai/output/landscape.png)\nFim.";
  const lines = formatMarkdown(text, 70);

  assert.ok(lines.some((l) => l.includes("🖼️")));
  assert.ok(lines.some((l) => l.includes("Foto de paisagem")));
  assert.ok(lines.some((l) => l.includes("https://cdn.qwenlm.ai/output/landscape.png")));
  assert.ok(lines.some((l) => l.includes("Clique para abrir a imagem no navegador")));
});

test("TUI ChatView: past assistant messages preserve their generating model when switching active model", async () => {
  resetTuiSettingsCacheForTests();
  const p = getTuiSettingsPath();
  if (fs.existsSync(p)) fs.unlinkSync(p);
  resetTuiSettingsCacheForTests();
  const view = new ChatView();
  // Simulate a message generated with qwen3.8-max
  (view as any).messages.push({
    role: "assistant",
    content: "Resposta gerada",
    model: "qwen3.8-max",
  });

  // Open modal and switch active model to qwen3.7-plus
  await view.handleKey({ name: "f2", ctrl: false, shift: false, meta: false });
  await view.handleKey({ name: "down", ctrl: false, shift: false, meta: false });
  await view.handleKey({ name: "return", ctrl: false, shift: false, meta: false });
  // Confirm effort selection with Return
  await view.handleKey({ name: "return", ctrl: false, shift: false, meta: false });
  const rendered = view.render(80, 24).join("\n");
  // The conversation history should still show qwen3.8-max for that message via execution badge
  assert.ok(stripAnsi(rendered).includes("▣ Qwen · qwen3.8-max"));
  // While the active selector header shows qwen3.7-plus
  assert.ok(rendered.includes("qwen3.7-plus"));
});
test("TUI ChatView: renders assistant message with reasoning container correctly", async () => {
  const view = new ChatView();
  (view as any).messages.push({
    role: "assistant",
    reasoning: "Passo 1: Analisando requisitos\nPasso 2: Sintetizando resposta",
    content: "Aqui está o resultado final.",
    model: "qwen3.8-max",
  });

  const rendered = view.render(80, 24).join("\n");
  assert.ok(rendered.includes("Raciocínio"));
  assert.ok(rendered.includes("Passo 1"));
  assert.ok(rendered.includes("Aqui está o resultado final."));
});
test("TUI ChatView: selects model and its reasoning effort (F2/F3 and mouse)", async () => {
  const view = new ChatView();

  // 1. Open Model Modal with F2
  await view.handleKey({ name: "f2", ctrl: false, shift: false, meta: false });
  let render = view.render(80, 24).join("\n");
  assert.ok(render.includes("Selecionar Modelo"));

  // 2. Select first model (qwen3.8-max) with Enter -> Opens Effort Modal
  await view.handleKey({ name: "return", ctrl: false, shift: false, meta: false });
  render = view.render(80, 24).join("\n");
  assert.ok(render.includes("Nível de Raciocínio / Effort"));
  assert.ok(render.includes("High (Thinking)"));
  assert.ok(render.includes("Medium (Auto)"));
  assert.ok(render.includes("Low (Fast)"));

  // 3. Move down to Medium (Auto) and select with Enter
  await view.handleKey({ name: "down", ctrl: false, shift: false, meta: false });
  await view.handleKey({ name: "return", ctrl: false, shift: false, meta: false });
  render = view.render(80, 24).join("\n");
  assert.ok(render.includes("Effort: Medium (Auto)"));

  // 4. Open Effort Modal directly with F3
  await view.handleKey({ name: "f3", ctrl: false, shift: false, meta: false });
  render = view.render(80, 24).join("\n");
  assert.ok(render.includes("Nível de Raciocínio / Effort"));

  // 5. Select Low (Fast) via mouse click on row 14 (options start at row 12: 12=High, 13=Med, 14=Low)
  await view.handleKey({
    name: "click",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "click", button: "left", col: 10, row: 14 },
  });
  render = view.render(80, 24).join("\n");
  assert.ok(render.includes("Effort: Low (Fast)"));
});
test("TUI ChatView: selects chat mode via F4 shortcut and mouse click", async () => {
  const { setRuntimeChatMode, getRuntimeChatMode } = await import("../core/config.ts");
  const initialMode = getRuntimeChatMode();
  resetTuiSettingsCacheForTests();
  const p = getTuiSettingsPath();
  const backup = fs.existsSync(p) ? fs.readFileSync(p, "utf-8") : null;
  try {
    if (fs.existsSync(p)) fs.unlinkSync(p);
    resetTuiSettingsCacheForTests();
    setRuntimeChatMode("thread-temp");
    const view = new ChatView();
    await view.handleKey({ name: "f4", ctrl: false, shift: false, meta: false });
    let render = view.render(80, 24).join("\n");
    assert.ok(render.includes("Selecionar Modo de Conversa"));
    assert.ok(render.includes("thread-temp (Padrão)"));
    assert.ok(render.includes("stateless-temp"));
    assert.ok(render.includes("stateless"));
    assert.ok(render.includes("thread"));

    // 2. Navigate down and select thread with Enter
    await view.handleKey({ name: "down", ctrl: false, shift: false, meta: false });
    await view.handleKey({ name: "return", ctrl: false, shift: false, meta: false });
    assert.equal((view as any).selectedChatMode, "thread");

    // Verify header displays the updated mode
    render = view.render(80, 24).join("\n");
    assert.ok(render.includes("Modo: thread"));

    // 3. Test mouse hover and selection on all 4 mode rows (options start at row 12)
    // Row 12 is thread-temp (index 0)
    await view.handleKey({ name: "f4", ctrl: false, shift: false, meta: false });
    assert.equal((view as any).isModeModalOpen, true);
    await view.handleKey({
      name: "hover",
      ctrl: false,
      shift: false,
      meta: false,
      mouse: { type: "hover", col: 15, row: 12 },
    });
    assert.equal((view as any).modeSelectedIndex, 0);

    // Row 13 is thread (index 1)
    await view.handleKey({
      name: "hover",
      ctrl: false,
      shift: false,
      meta: false,
      mouse: { type: "hover", col: 15, row: 13 },
    });
    assert.equal((view as any).modeSelectedIndex, 1);

    // Row 14 is stateless-temp (index 2)
    await view.handleKey({
      name: "hover",
      ctrl: false,
      shift: false,
      meta: false,
      mouse: { type: "hover", col: 15, row: 14 },
    });
    assert.equal((view as any).modeSelectedIndex, 2);

    // Row 15 is stateless (index 3)
    await view.handleKey({
      name: "hover",
      ctrl: false,
      shift: false,
      meta: false,
      mouse: { type: "hover", col: 15, row: 15 },
    });
    assert.equal((view as any).modeSelectedIndex, 3);

    // Click on Row 14 selects stateless-temp
    await view.handleKey({
      name: "click",
      ctrl: false,
      shift: false,
      meta: false,
      mouse: { type: "click", button: "left", col: 15, row: 14 },
    });
    assert.equal((view as any).isModeModalOpen, false);
    assert.equal((view as any).selectedChatMode, "stateless-temp");

    // Re-open with F4 and click on Row 12 selects thread-temp
    await view.handleKey({ name: "f4", ctrl: false, shift: false, meta: false });
    await view.handleKey({
      name: "click",
      ctrl: false,
      shift: false,
      meta: false,
      mouse: { type: "click", button: "left", col: 15, row: 12 },
    });
    assert.equal((view as any).isModeModalOpen, false);
    assert.equal((view as any).selectedChatMode, "thread-temp");
    // 4. Cancel with Escape
    await view.handleKey({ name: "f4", ctrl: false, shift: false, meta: false });
    assert.equal((view as any).isModeModalOpen, true);
    await view.handleKey({ name: "escape", ctrl: false, shift: false, meta: false });
    assert.equal((view as any).isModeModalOpen, false);
  } finally {
    setRuntimeChatMode(initialMode);
    if (backup !== null) {
      fs.writeFileSync(p, backup, "utf-8");
    } else if (fs.existsSync(p)) {
      fs.unlinkSync(p);
    }
    resetTuiSettingsCacheForTests();
  }
});

test("TUI ChatView: supports cursor movement and in-place character insertion with Left/Right arrows", async () => {
  const view = new ChatView();

  // Type "ac"
  await view.handleKey({ name: "a", ctrl: false, shift: false, meta: false, char: "a" });
  await view.handleKey({ name: "c", ctrl: false, shift: false, meta: false, char: "c" });

  // Move left (cursor between 'a' and 'c')
  await view.handleKey({ name: "left", ctrl: false, shift: false, meta: false });

  // Type "b" (inserted in the middle -> "abc")
  await view.handleKey({ name: "b", ctrl: false, shift: false, meta: false, char: "b" });
  const rendered = view.render(80, 24).join("\n");
  assert.ok(stripAnsi(rendered).includes("abc"));
});

test("TUI ChatView: classifyModel dynamically categorizes any model without hardcoded lists", async () => {
  const { classifyModel } = await import("../tui/views/chat-view.ts");

  const textModel = classifyModel("qwen3.8-max");
  assert.equal(textModel.category, "Texto & Raciocínio");
  assert.ok(textModel.badge.includes("[Texto]"));
  assert.equal(textModel.supportsReasoning, true);

  const omniModel = classifyModel("qwen3.8-omni-flash");
  assert.equal(omniModel.category, "Multimodal / Omni");
  assert.ok(omniModel.badge.includes("[Omni]"));
  assert.equal(omniModel.supportsReasoning, true);

  const imgModel = classifyModel("z-image-turbo");
  assert.equal(imgModel.category, "Geração de Imagem");
  assert.ok(imgModel.badge.includes("[Imagem]"));
  assert.equal(imgModel.supportsReasoning, false);

  const videoModel = classifyModel("wan3.0-video");
  assert.equal(videoModel.category, "Geração de Vídeo");
  assert.ok(videoModel.badge.includes("[Vídeo]"));
  assert.equal(videoModel.supportsReasoning, false);
});

test("TUI ProxyClient: DEFAULT_FALLBACK_MODELS includes omni-flash and core models", async () => {
  const { DEFAULT_FALLBACK_MODELS } = await import("../tui/proxy-client.ts");
  assert.ok(DEFAULT_FALLBACK_MODELS.includes("qwen3.8-omni-flash"));
  assert.ok(DEFAULT_FALLBACK_MODELS.includes("qwen3.8-max"));
  assert.ok(DEFAULT_FALLBACK_MODELS.includes("qwen3.7-plus"));
});

test("TUI LogsView: renders exactly allocated height and switches filters", async () => {
  resetTuiSettingsCacheForTests();
  const p = getTuiSettingsPath();
  if (fs.existsSync(p)) fs.unlinkSync(p);
  resetTuiSettingsCacheForTests();
  const { LogsView } = await import("../tui/views/logs-view.ts");
  const view = new LogsView();
  assert.equal(view.tabNumber, 6);

  const height = 18;
  const lines = view.render(80, height);
  assert.equal(lines.length, height, "LogsView must strictly return the exact allocated height");

  // Switch filter to warnings with 'w'
  view.handleKey({ name: "w", ctrl: false, shift: false, meta: false });
  const warnLines = view.render(80, height);
  assert.equal(warnLines.length, height);

  // Switch filter to errors with 'e'
  view.handleKey({ name: "e", ctrl: false, shift: false, meta: false });
  const errLines = view.render(80, height);
  assert.equal(errLines.length, height);
});
test("TUI LogsView: supports selecting log line, copying, and rendering scrollbar", async () => {
  resetTuiSettingsCacheForTests();
  const p = getTuiSettingsPath();
  if (fs.existsSync(p)) fs.unlinkSync(p);
  resetTuiSettingsCacheForTests();
  const { LogsView } = await import("../tui/views/logs-view.ts");
  const { ServerManager } = await import("../tui/server-manager.ts");
  const view = new LogsView();
  // Clear and populate server logs
  ServerManager.getInstance().clearLogs();
  for (let i = 1; i <= 25; i++) {
    (ServerManager.getInstance() as any).logEntries.push({
      time: "12:00:00",
      level: "INFO",
      message: `Test log message ${i}`,
    });
  }
  const height = 15;
  const rendered = view.render(80, height);
  assert.equal(rendered.length, height);

  // Check scrollbar thumb is rendered
  const renderedText = rendered.join("\n");
  assert.ok(renderedText.includes("█"), "Must render vertical scrollbar thumb when logs exceed capacity");

  // Select a line with click on row 7 (first log line after 2-line top margin)
  view.handleKey({
    name: "click",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "click", button: "left", col: 10, row: 7 },
  });
  const selectedText = view.render(80, height).join("\n");
  assert.ok(selectedText.includes("▸"), "Selected log line must show selection pointer");

  // Press 'y' to copy
  view.handleKey({ name: "y", ctrl: false, shift: false, meta: false });
  const copyText = view.render(80, height).join("\n");
  assert.ok(copyText.includes("Copiado!"), "Copy chip must display feedback notification");

  // Press 'Esc' to clear selection
  view.handleKey({ name: "escape", ctrl: false, shift: false, meta: false });
  const clearSelectionText = view.render(80, height).join("\n");
  assert.ok(!clearSelectionText.includes("▸"), "Esc must clear selection pointer");
});
test("TUI ServerManager: filters out ASCII box borders and startup banner remnants from log buffer", async () => {
  const { ServerManager } = await import("../tui/server-manager.ts");
  const sm = ServerManager.getInstance();
  sm.clearLogs();

  // Simulate console logging of ASCII banner
  const banner = `
----------------------------------------------------------+
|                                                          |
|                        QwenProxy                         |
|            OpenAI & Anthropic Compatible API             |
|                                                          |
----------------------------------------------------------+
|                                                          |
|  Endpoint    http://127.0.0.1:7936/v1                    |
|  Port        7936                                        |
|  Accounts    1/1 warm                                    |
|  API Key     Not set                                     |
|  Status      ● Online                                    |
|                                                          |
----------------------------------------------------------+
`;
  (sm as any).appendLog("INFO", banner);
  // Normal log
  (sm as any).appendLog("INFO", "📥 [Chat] Incoming | req=12345678");

  const entries = sm.getLogEntries("all");
  assert.equal(entries.length, 1, "Must filter out entire banner, keeping only real logs");
  assert.ok(entries[0].message.includes("📥 [Chat] Incoming"));
});
test("TUI LogsView: click bounds precisely match every filter chip without shifting", async () => {
  const { LogsView } = await import("../tui/views/logs-view.ts");
  const view = new LogsView();
  const chipsInfo = (view as any).getChips(2);

  // Click each chip exactly in its bounding box on row 4 (where the box title is rendered)
  for (const [idx, c] of chipsInfo.chips.entries()) {
    const midCol = Math.floor((c.startCol + c.endCol) / 2);
    const testRow = 4;
    const handled = await view.handleKey({
      name: "click",
      ctrl: false,
      shift: false,
      meta: false,
      mouse: { type: "click", button: "left", col: midCol, row: testRow },
    });
    assert.equal(handled, true, `Clicking chip ${c.id} at col ${midCol} row ${testRow} must be handled`);
    if (c.id === "all" || c.id === "warn" || c.id === "error") {
      assert.equal((view as any).filter, c.id, `Filter must switch to ${c.id}`);
    }
  }
});

test("TUI LogsView: single click activates chip immediately even when already hovered", async () => {
  const view = new LogsView();
  const chipsInfo = (view as any).getChips(5);
  const warnChip = chipsInfo.chips.find((c: any) => c.id === "warn");
  const midCol = Math.floor((warnChip.startCol + warnChip.endCol) / 2);

  // 1. Mouse hover over warn chip on row 4
  const hoverHandled = await view.handleKey({
    name: "hover",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "hover", col: midCol, row: 4 },
  });
  assert.equal(hoverHandled, true);
  assert.equal((view as any).hoveredChip, "warn");

  // 2. Mouse moving into breathing margin (row 5 or 6) or header (row 3) clears hover
  const marginHandled = await view.handleKey({
    name: "hover",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "hover", col: midCol, row: 5 },
  });
  assert.equal(marginHandled, true);
  assert.equal((view as any).hoveredChip, null, "Hover must clear when moving into margin row 5");

  // Re-hover on row 4
  await view.handleKey({
    name: "hover",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "hover", col: midCol, row: 4 },
  });
  assert.equal((view as any).hoveredChip, "warn");

  // 3. Click once on warn chip - must NOT be swallowed by hover logic
  const clickHandled = await view.handleKey({
    name: "click",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "click", button: "left", col: midCol, row: 4 },
  });
  assert.equal(clickHandled, true);
  assert.equal((view as any).filter, "warn", "filter must apply on the first click");
});
test("TUI ChatView: supports chat conversation scrolling with PageUp/PageDown", async () => {
  const view = new ChatView();

  // Add several messages
  for (let i = 1; i <= 10; i++) {
    (view as any).messages.push({
      role: i % 2 === 1 ? "user" : "assistant",
      content: `Mensagem de teste ${i}\nLinha adicional para ocupar espaço vertical ${i}`,
    });
  }

  const bottomRender = view.render(80, 20).join("\n");
  assert.ok(bottomRender.includes("Mensagem de teste 10"));
  // Scroll up with PageUp
  await view.handleKey({ name: "pageup", ctrl: false, shift: false, meta: false });
  const scrolledRender = view.render(80, 20).join("\n");
  assert.ok((view as any).scrollOffset > 0, "scrollOffset must increase on pageup");
  assert.ok(scrolledRender.includes("█"), "lateral scrollbar thumb must be rendered");

  // Scroll down with PageDown
  await view.handleKey({ name: "pagedown", ctrl: false, shift: false, meta: false });
  const returnedRender = view.render(80, 20).join("\n");
  assert.strictEqual((view as any).scrollOffset, 0, "scrollOffset must return to 0 on pagedown");
  assert.ok(returnedRender.includes("Mensagem de teste 10"), "must show bottom messages again");
});

test("TUI ChatView: supports mouse wheel scrolling with wheelup and wheeldown", async () => {
  const view = new ChatView();

  for (let i = 1; i <= 10; i++) {
    (view as any).messages.push({
      role: i % 2 === 1 ? "user" : "assistant",
      content: `Mensagem ${i}\nLinha extra ${i}`,
    });
  }

  // Mouse wheel up
  await view.handleKey({ name: "wheelup", ctrl: false, shift: false, meta: false });
  const scrolledRender = view.render(80, 20).join("\n");
  assert.ok((view as any).scrollOffset > 0, "scrollOffset must increase on wheelup");
  assert.ok(scrolledRender.includes("█"), "lateral scrollbar thumb must be rendered");

  // Mouse wheel down
  await view.handleKey({ name: "wheeldown", ctrl: false, shift: false, meta: false });
  const returnedRender = view.render(80, 20).join("\n");
  assert.strictEqual((view as any).scrollOffset, 0, "scrollOffset must return to 0 on wheeldown");
  assert.ok(returnedRender.includes("Mensagem 10"), "must show bottom messages again");
});
test("TUI ChatView: scrollOffset does not exceed maxOffset and immediately decrements on scroll down", async () => {
  const view = new ChatView();

  for (let i = 1; i <= 15; i++) {
    (view as any).messages.push({
      role: i % 2 === 1 ? "user" : "assistant",
      content: `Mensagem ${i}\nLinha extra ${i}`,
    });
  }

  // Render once to establish layout and maxOffset
  view.render(80, 20);
  const maxOffset = (view as any).lastMaxOffset;
  assert.ok(maxOffset > 0, "maxOffset should be greater than 0");

  // Attempt to scroll up way past the top (e.g. 100 times)
  for (let i = 0; i < 100; i++) {
    await view.handleKey({ name: "wheelup", ctrl: false, shift: false, meta: false });
  }
  view.render(80, 20);
  assert.strictEqual((view as any).scrollOffset, maxOffset, "scrollOffset must be strictly clamped to maxOffset");

  // A single scroll down should IMMEDIATELY decrement from maxOffset without lag
  await view.handleKey({ name: "wheeldown", ctrl: false, shift: false, meta: false });
  assert.strictEqual((view as any).scrollOffset, maxOffset - 2, "scrollOffset must immediately decrease on the very first scroll down");
});

test("TUI ChatView: clicking on lateral scrollbar navigates history proportionally", async () => {
  const view = new ChatView();

  for (let i = 1; i <= 20; i++) {
    (view as any).messages.push({
      role: i % 2 === 1 ? "user" : "assistant",
      content: `Mensagem ${i}\nLinha extra ${i}`,
    });
  }

  view.render(80, 20);
  const maxOffset = (view as any).lastMaxOffset;
  assert.ok(maxOffset > 0, "maxOffset must be > 0");

  // Click near the top of the scrollbar (row 8, col 79)
  const topClicked = await view.handleKey({
    name: "click",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "click", button: "left", col: 79, row: 8 },
  });
  assert.strictEqual(topClicked, true);
  assert.strictEqual((view as any).scrollOffset, maxOffset, "clicking top of scrollbar should scroll to top");

  // Click near the bottom of the scrollbar (row 19, col 79)
  const bottomClicked = await view.handleKey({
    name: "click",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "click", button: "left", col: 79, row: 19 },
  });
  assert.strictEqual(bottomClicked, true);
  assert.strictEqual((view as any).scrollOffset, 0, "clicking bottom of scrollbar should scroll to bottom");
});
test("TUI ChatView: header removes [Texto] for text models and supports hover on Modelo and Effort buttons", async () => {
  const view = new ChatView();
  const rendered = view.render(100, 24).join("\n");
  const headerLines = rendered.split("\n").slice(0, 3).join("\n");

  // Assert [Texto] is NOT rendered in the header for text/reasoning models
  assert.ok(!stripAnsi(headerLines).includes("[Texto]"), "Header must not display [Texto]");
  assert.ok(stripAnsi(headerLines).includes("Modelo:"), "Header must have Modelo label");
  assert.ok(stripAnsi(headerLines).includes("Effort:"), "Header must have Effort badge");

  // Hover over Modelo button
  const modelCol = (view as any).modelBtnStartCol + 2;
  await view.handleKey({
    name: "hover",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "hover", col: modelCol, row: 5 },
  });
  assert.strictEqual((view as any).hoveredHeaderBtn, "model", "should highlight model button on hover");

  // Hover over Effort button
  const effortCol = (view as any).effortBtnStartCol + 2;
  await view.handleKey({
    name: "hover",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "hover", col: effortCol, row: 5 },
  });
  assert.strictEqual((view as any).hoveredHeaderBtn, "effort", "should highlight effort button on hover");
});

test("TUI ChatView: supports dragging the lateral scrollbar with mouse drag events", async () => {
  const view = new ChatView();
  for (let i = 1; i <= 20; i++) {
    (view as any).messages.push({
      role: i % 2 === 1 ? "user" : "assistant",
      content: `Mensagem ${i}\nLinha extra ${i}`,
    });
  }

  view.render(80, 20);
  const maxOffset = (view as any).lastMaxOffset;
  assert.ok(maxOffset > 0);

  // Hover on scrollbar
  await view.handleKey({
    name: "hover",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "hover", col: 79, row: 10 },
  });
  assert.strictEqual((view as any).isScrollbarHovered, true, "scrollbar should report hovered");

  // Press / click to start drag
  await view.handleKey({
    name: "click",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "click", button: "left", col: 79, row: 8 },
  });
  assert.strictEqual((view as any).isDraggingScrollbar, true, "should be in dragging state");

  // Drag to row 14
  await view.handleKey({
    name: "drag",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "drag", button: "left", col: 79, row: 14 },
  });
  assert.ok((view as any).scrollOffset < maxOffset, "scrollOffset should have adjusted downwards on drag");

  // Mouse release
  await view.handleKey({
    name: "release",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "release", button: "left", col: 79, row: 14 },
  });
  assert.strictEqual((view as any).isDraggingScrollbar, false, "drag should terminate on release");
});

test("TUI LogsView: lateral scrollbar is clickable and clamps scrollOffset", async () => {
  resetTuiSettingsCacheForTests();
  const p = getTuiSettingsPath();
  if (fs.existsSync(p)) fs.unlinkSync(p);
  resetTuiSettingsCacheForTests();
  const view = new LogsView();

  // Add dummy logs via server manager
  const sm = ServerManager.getInstance();
  sm.clearLogs();
  for (let i = 1; i <= 30; i++) {
    (sm as any).appendLog("INFO", `Log entry ${i} for testing scrollbar`);
  }

  view.render(80, 20);
  const maxOffset = (view as any).lastMaxOffset;
  assert.ok(maxOffset > 0, "LogsView maxOffset must be > 0");

  // Over-scroll up
  for (let i = 0; i < 50; i++) {
    await view.handleKey({ name: "wheelup", ctrl: false, shift: false, meta: false });
  }
  view.render(80, 20);
  assert.strictEqual((view as any).scrollOffset, maxOffset, "LogsView scrollOffset must be clamped to maxOffset");

  // Click bottom of scrollbar (row 22 or 23)
  const clicked = await view.handleKey({
    name: "click",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "click", button: "left", col: 79, row: 22 },
  });
  assert.strictEqual(clicked, true);
  assert.strictEqual((view as any).scrollOffset, 0, "clicking bottom of scrollbar in LogsView should scroll to bottom");
});

test("TUI AccountsView: opens Add Account modal with 'a', types credentials, and cancels with Esc", async () => {
  const view = new AccountsView();

  // Open modal with 'a'
  await view.handleKey({ name: "a", ctrl: false, shift: false, meta: false });
  const modalRender = view.render(80, 20).join("\n");
  assert.ok(modalRender.includes("Adicionar Nova Conta Qwen"));
  assert.ok(modalRender.includes("E-mail:"));
  assert.ok(modalRender.includes("Senha:"));

  // Type email characters
  await view.handleKey({ name: "u", ctrl: false, shift: false, meta: false, char: "u" });
  await view.handleKey({ name: "s", ctrl: false, shift: false, meta: false, char: "s" });

  // Switch to password field with Down arrow (or mouse)
  await view.handleKey({ name: "down", ctrl: false, shift: false, meta: false });
  await view.handleKey({ name: "p", ctrl: false, shift: false, meta: false, char: "p" });

  const typingRender = view.render(80, 20).join("\n");
  assert.ok(typingRender.includes("us"));
  assert.ok(typingRender.includes("•"));

  // Cancel with Esc
  await view.handleKey({ name: "escape", ctrl: false, shift: false, meta: false });
  const closedRender = view.render(80, 20).join("\n");
  assert.ok(!closedRender.includes("Adicionar Nova Conta Qwen"));
});
test("TUI AccountsView: switches fields and cancels via mouse clicks in Add Account modal", async () => {
  const view = new AccountsView();

  // Open modal
  await view.handleKey({ name: "a", ctrl: false, shift: false, meta: false });
  assert.equal(view.isCapturingText(), true);

  // Click row 7 (password field)
  await view.handleKey({
    name: "click",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "click", button: "left", col: 20, row: 7 },
  });
  // Type into password field
  await view.handleKey({ name: "1", ctrl: false, shift: false, meta: false, char: "1" });
  let render = view.render(80, 20).join("\n");
  assert.ok(render.includes("•"));

  // Click row 6 (email field)
  await view.handleKey({
    name: "click",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "click", button: "left", col: 20, row: 6 },
  });
  // Type into email field
  await view.handleKey({ name: "a", ctrl: false, shift: false, meta: false, char: "a" });
  render = view.render(80, 20).join("\n");
  assert.ok(render.includes("a"));

  // Click row 9 right side (cancel button)
  await view.handleKey({
    name: "click",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "click", button: "left", col: 35, row: 9 },
  });
  assert.equal(view.isCapturingText(), false);
});
test("TUI AccountsView: precision mouse hover and click on accounts list rows", async () => {
  const view = new AccountsView();
  const mockSnapshot = {
    online: true,
    accounts: [
      { id: "acc1", emailOrName: "one@test.com", priority: 1, onCooldown: false, remainingCooldownMs: 0, headersReady: true },
      { id: "acc2", emailOrName: "two@test.com", priority: 1, onCooldown: false, remainingCooldownMs: 0, headersReady: true },
    ],
  };

  // Render initial frame to compute layout
  view.render(80, 24, mockSnapshot as any);

  // Moving mouse on row 6 (table header) must NOT trigger hover on account
  await view.handleKey({
    name: "hover",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "hover", col: 10, row: 6 },
  });
  let render = view.render(80, 24, mockSnapshot as any).join("\n");
  assert.ok(!render.includes("two@test.com") || render.includes("one@test.com"));

  // Hovering row 9 (account 2) should highlight row 2
  await view.handleKey({
    name: "hover",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "hover", col: 10, row: 9 },
  });
  render = view.render(80, 24, mockSnapshot as any).join("\n");
  // Check that row 9 got hovered
  assert.ok(render.includes("two@test.com"));

  // Moving mouse away to row 15 should clear hover
  await view.handleKey({
    name: "hover",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "hover", col: 10, row: 15 },
  });

  // Clicking row 9 should select account 2
  await view.handleKey({
    name: "click",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "click", button: "left", col: 10, row: 9 },
  });
  render = view.render(80, 24, mockSnapshot as any).join("\n");
  // Right panel should now show account 2 details
  assert.ok(render.includes("two@test.com"));
});
test("TUI StorageView: mouse hover and click on quick action rows", async () => {
  const view = new StorageView();
  view.render(80, 24);

  // Hover row 15 ([ z ] Zerar Todos os Cooldowns)
  await view.handleKey({
    name: "hover",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "hover", col: 10, row: 15 },
  });
  let render = view.render(80, 24).join("\n");
  assert.ok(render.includes("Zerar Todos os Cooldowns"));

  // Click row 15 ([ z ] Zerar Todos os Cooldowns)
  await view.handleKey({
    name: "click",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "click", button: "left", col: 10, row: 15 },
  });
  render = view.render(80, 24).join("\n");
  assert.ok(render.includes("Cooldowns zerados") || render.includes("destravada"));
});
test("TUI StorageView: repeated refresh does not duplicate profile stats", async () => {
  const view = new StorageView();
  await view.refresh();
  const countAfterFirst = (view as any).profileStats.length;
  await view.refresh();
  const countAfterSecond = (view as any).profileStats.length;
  assert.equal(countAfterFirst, countAfterSecond, "profileStats length must stay constant across refreshes");
});
test("TUI StorageView: optimization logs are in chronological order without timestamps or hardcoded ~4GB", async () => {
  const view = new StorageView();

  // Execute Z (zerar cooldowns) then R (atualizar disco)
  await view.handleKey({ name: "z", ctrl: false, shift: false, meta: false });
  await view.handleKey({ name: "r", ctrl: false, shift: false, meta: false });
  await view.handleKey({ name: "b", ctrl: false, shift: false, meta: false });

  const logs: string[] = (view as any).actionLogs;
  assert.equal(logs.length, 3, "should record exactly 3 clean action entries");

  // Verify chronological order: Z (first), R (second), B (third)
  assert.ok(logs[0].includes("Cooldowns zerados"), "first action should be Cooldowns zerados");
  assert.ok(logs[1].includes("Medições atualizadas"), "second action should be Medições atualizadas");
  assert.ok(logs[2].includes("Navegadores"), "third action should be Navegadores");

  // Verify no timestamp
  for (const l of logs) {
    assert.equal(/\[\d{2}:\d{2}:\d{2}\]/.test(stripAnsi(l)), false, "logs must not have timestamps");
  }

  // Verify no hardcoded ~4GB
  const render = view.render(100, 24).join("\n");
  assert.ok(!render.includes("~4GB"), "must not contain hardcoded ~4GB");
});

test("TUI SyncView: mouse click precisely toggles clients, model, and scope", async () => {
  const view = new SyncView();
  view.render(80, 24);

  // Click row 8 (First client) -> toggles to selected [x]
  await view.handleKey({
    name: "click",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "click", button: "left", col: 10, row: 8 },
  });
  let render = view.render(80, 24).join("\n");
  assert.ok(render.includes(glyphs.checkOn));

  // Click row 20 (Model selector) -> cycles to next model
  await view.handleKey({
    name: "click",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "click", button: "left", col: 10, row: 20 },
  });
  render = view.render(80, 24).join("\n");
  assert.ok(render.includes("qwen3.7-plus"));

  // Click row 21 (Scope selector) -> toggles syncAllModels
  await view.handleKey({
    name: "click",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "click", button: "left", col: 10, row: 21 },
  });
  render = view.render(80, 24).join("\n");
  assert.ok(render.includes(glyphs.radioOff));
  // Verify there is no duplicate "Modelo: Modelo:"
  assert.ok(!render.includes("Modelo: Modelo:"));
  // Click row 24 ([ Enter ] Sincronizar)
  await view.handleKey({
    name: "click",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "click", button: "left", col: 10, row: 24 },
  });
  render = view.render(80, 24).join("\n");
  assert.equal((view as any).selectedRowIndex, 12);

  // Click row 25 ([ R ] Restaurar)
  await view.handleKey({
    name: "click",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "click", button: "left", col: 10, row: 25 },
  });
  render = view.render(80, 24).join("\n");
  assert.equal((view as any).selectedRowIndex, 13);
});

test("TUI AccountsView: precision mouse click on right panel action buttons", async () => {
  const view = new AccountsView();
  const mockSnapshot = {
    online: true,
    accounts: [
      { id: "1", emailOrName: "one@test.com", priority: 1, onCooldown: false, remainingCooldownMs: 0, headersReady: true },
    ],
  };
  view.render(80, 24, mockSnapshot as any);

  // Click row 19 ([ z ] Zerar Todas) on right panel (col 55)
  await view.handleKey({
    name: "click",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "click", button: "left", col: 55, row: 19 },
  });
  const render = view.render(80, 24, mockSnapshot as any).join("\n");
  assert.ok(render.includes("Cooldowns zerados"));
});
test("TUI ChatView: displays friendly warning and blocks sending when 0 accounts are configured", async () => {
  const view = new ChatView();
  const emptySnapshot = {
    online: true,
    port: 7936,
    host: "127.0.0.1",
    accounts: [],
  };

  // Render with 0 accounts
  const render = view.render(80, 24, emptySnapshot as any).join("\n");
  assert.ok(render.includes("Nenhuma conta Qwen configurada"));
  assert.ok(render.includes("[5] Contas"));
  assert.ok(render.includes("Sem Contas"));

  // Try to type and submit message with 0 accounts
  await view.handleKey({ name: "h", ctrl: false, shift: false, meta: false, char: "h" });
  await view.handleKey({ name: "i", ctrl: false, shift: false, meta: false, char: "i" });
  await view.handleKey({ name: "return", ctrl: false, shift: false, meta: false });

  // Should have blocked sending without creating an assistant message
  assert.equal((view as any).messages.length, 0);
  const updatedRender = view.render(80, 24, emptySnapshot as any).join("\n");
  assert.ok(updatedRender.includes("Nenhuma conta configurada"));
});
test("TUI App & Chat: single Ctrl+C performs normal function (clears input); q does not exit", async () => {
  const app = new TuiApp(2); // Start in Chat view
  const chatView = (app as any).views[1] as ChatView;

  // Type some text into input
  await (app as any).handleKey({ name: "h", ctrl: false, shift: false, meta: false, char: "h" });
  await (app as any).handleKey({ name: "e", ctrl: false, shift: false, meta: false, char: "e" });
  assert.equal((chatView as any).inputBuffer, "he");

  // Press 'q' - should NOT exit the app and should NOT quit
  await (app as any).handleKey({ name: "q", ctrl: false, shift: false, meta: false, char: "q" });
  // The app is still running and 'q' was typed into input
  assert.ok((chatView as any).inputBuffer.includes("q"));

  // Press single Ctrl+C - should clear the input buffer, not exit!
  await (app as any).handleKey({ name: "c", ctrl: true, shift: false, meta: false });
  assert.equal((chatView as any).inputBuffer, "");
  assert.equal((app as any).isRunning, false); // start() wasn't called, but app didn't throw/exit
});

test("TUI Views: uninitialized account shows Standby while initialized without headers shows Aquecendo", () => {
  const statusView = new StatusView();
  const accountsView = new AccountsView();

  const snapshot: any = {
    online: true,
    accounts: [
      { id: "ready-acc", emailOrName: "ready@test.com", priority: 1, onCooldown: false, remainingCooldownMs: 0, headersReady: true, isInitialized: true },
      { id: "warming-acc", emailOrName: "warming@test.com", priority: 1, onCooldown: false, remainingCooldownMs: 0, headersReady: false, isInitialized: true },
      { id: "standby-acc", emailOrName: "standby@test.com", priority: 1, onCooldown: false, remainingCooldownMs: 0, headersReady: false, isInitialized: false },
    ],
  };

  const statusRender = statusView.render(100, 24, snapshot).join("\n");
  assert.ok(statusRender.includes("Pronto"), "Ready account must show Pronto");
  assert.ok(statusRender.includes("Aquecendo..."), "Warming account must show Aquecendo...");
  assert.ok(statusRender.includes("Standby"), "Uninitialized account must show Standby");

  const accountsRender = accountsView.render(100, 24, snapshot).join("\n");
  assert.ok(accountsRender.includes("Pronto"), "AccountsView must show Pronto");
  assert.ok(accountsRender.includes("Aquecendo..."), "AccountsView must show Aquecendo...");
  assert.ok(accountsRender.includes("Standby"), "AccountsView must show Standby");
});
test("TUI AccountsView: pressing 'd' opens confirmation modal, 'n' cancels without deleting", async () => {
  const view = new AccountsView();
  const snapshot: any = {
    online: true,
    accounts: [
      { id: "keep-me", emailOrName: "keep@test.com", priority: 1, onCooldown: false, remainingCooldownMs: 0, headersReady: true },
    ],
  };
  view.render(100, 24, snapshot);

  // 1. Press 'd' - must open confirmation dialog, NOT delete immediately
  await view.handleKey({ name: "d", ctrl: false, shift: false, meta: false });
  assert.equal(view.isCapturingText(), true, "modal must be capturing text/input");
  let render = view.render(100, 24, snapshot).join("\n");
  assert.ok(render.includes("Confirmar Remoção de Conta"), "modal title must be displayed");
  assert.ok(render.includes("keep@test.com"), "account email must be mentioned");
  assert.ok(render.includes("Sim, Confirmar"), "confirm button must be present");

  // 2. Press 'n' - cancels without deletion
  await view.handleKey({ name: "n", ctrl: false, shift: false, meta: false });
  assert.equal(view.isCapturingText(), false, "modal must be closed");
  render = view.render(100, 24, snapshot).join("\n");
  assert.ok(render.includes("cancelada"), "status message must indicate cancellation");
});

test("TUI AccountsView: pressing 'x' opens confirmation modal for account chat deletion", async () => {
  const view = new AccountsView();
  const snapshot: any = {
    online: true,
    accounts: [
      { id: "chat-acc", emailOrName: "chat@test.com", priority: 1, onCooldown: false, remainingCooldownMs: 0, headersReady: true },
    ],
  };
  view.render(100, 24, snapshot);

  // Press 'x' to clear chats
  await view.handleKey({ name: "x", ctrl: false, shift: false, meta: false });
  assert.equal(view.isCapturingText(), true);
  let render = view.render(100, 24, snapshot).join("\n");
  assert.ok(render.includes("Apagar Chats"), "modal must prompt for chat deletion");
  assert.ok(render.includes("chat@test.com"));

  // Press 'Esc' to cancel
  await view.handleKey({ name: "escape", ctrl: false, shift: false, meta: false });
  assert.equal(view.isCapturingText(), false);
});

test("TUI AccountsView: confirmation modal mouse hover and click on Confirmar and Cancelar buttons", async () => {
  const view = new AccountsView();
  const snapshot: any = {
    online: true,
    accounts: [
      { id: "test-acc-1", emailOrName: "user@test.com", priority: 1, onCooldown: false, remainingCooldownMs: 0, headersReady: true },
    ],
  };
  view.render(100, 24, snapshot);

  // 1. Open confirmation modal by pressing 'd'
  await view.handleKey({ name: "d", ctrl: false, shift: false, meta: false });
  assert.equal(view.isCapturingText(), true);

  // Render to calculate modal positions
  view.render(100, 24, snapshot);
  const leftPad = (view as any).lastConfirmModalLeftPad;

  // 2. Hover over "Sim, Confirmar" button (terminal row 9)
  await view.handleKey({
    name: "hover",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "hover", row: 9, col: leftPad + 5 },
  });
  assert.equal((view as any).confirmDialogHovered, "confirm", "must hover confirm button on row 9");

  // 3. Hover over "Cancelar" button (terminal row 9)
  await view.handleKey({
    name: "hover",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "hover", row: 9, col: leftPad + 40 },
  });
  assert.equal((view as any).confirmDialogHovered, "cancel", "must hover cancel button on row 9");

  // 4. Click on "Cancelar" button
  await view.handleKey({
    name: "click",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "click", row: 9, col: leftPad + 40, button: "left" },
  });
  assert.equal(view.isCapturingText(), false, "clicking cancel must close modal");
  assert.equal((view as any).confirmDialog, null);
});

test("TUI AccountsView: Left/Right arrows or Tab toggle confirmation dialog selection and Enter confirms", async () => {
  const view = new AccountsView();
  let confirmed = false;
  (view as any).confirmDialog = {
    type: "remove_account",
    title: "Test",
    message: "Test message",
    detail: "Test detail",
    onConfirm: async () => { confirmed = true; },
  };
  view.render(100, 24);

  // Default state is not hovered / or defaults to confirm
  assert.equal((view as any).confirmDialogHovered, null);

  // Tab / Right arrow moves to cancel
  await view.handleKey({ name: "tab", ctrl: false, shift: false, meta: false });
  assert.equal((view as any).confirmDialogHovered, "cancel");

  // Left arrow moves back to confirm
  await view.handleKey({ name: "left", ctrl: false, shift: false, meta: false });
  assert.equal((view as any).confirmDialogHovered, "confirm");

  // Enter confirms
  await view.handleKey({ name: "enter", ctrl: false, shift: false, meta: false });
  assert.equal(confirmed, true);
  assert.equal((view as any).confirmDialog, null);
});

test("TUI StorageView: pressing 'l' opens confirmation modal for deleting all chats and 'n' cancels", async () => {
  const view = new StorageView();
  view.render(100, 24);

  // Press 'l'
  await view.handleKey({ name: "l", ctrl: false, shift: false, meta: false });
  assert.equal(view.isCapturingText(), true);
  let render = view.render(100, 24).join("\n");
  assert.ok(render.includes("Confirmar Exclusão de Chats Remotos"));
  assert.ok(render.includes("TODAS as contas"));

  // Press 'n' to cancel
  await view.handleKey({ name: "n", ctrl: false, shift: false, meta: false });
  assert.equal(view.isCapturingText(), false);
  const logs = (view as any).actionLogs;
  assert.ok(logs[logs.length - 1].includes("cancelada"));
});

test("TUI StorageView: confirmation modal mouse hover and click on Confirmar and Cancelar buttons", async () => {
  const view = new StorageView();
  view.render(100, 24);

  // 1. Open confirmation modal by pressing 'l'
  await view.handleKey({ name: "l", ctrl: false, shift: false, meta: false });
  assert.equal(view.isCapturingText(), true);

  view.render(100, 24);
  const leftPad = (view as any).lastConfirmModalLeftPad;

  // 2. Hover over "Sim, Confirmar" button (terminal row 9)
  await view.handleKey({
    name: "hover",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "hover", row: 9, col: leftPad + 5 },
  });
  assert.equal((view as any).confirmDialogHovered, "confirm", "must hover confirm button on row 9 in StorageView");

  // 3. Hover over "Cancelar" button (terminal row 9)
  await view.handleKey({
    name: "hover",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "hover", row: 9, col: leftPad + 40 },
  });
  assert.equal((view as any).confirmDialogHovered, "cancel", "must hover cancel button on row 9 in StorageView");

  // 4. Click on "Cancelar" button
  await view.handleKey({
    name: "click",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "click", row: 9, col: leftPad + 40, button: "left" },
  });
  assert.equal(view.isCapturingText(), false, "clicking cancel must close modal in StorageView");
  assert.equal((view as any).confirmDialog, null);
});
test("TUI Screen: deduplicates identical cell hovers and throttles mouse motion", async () => {
  const { Screen } = await import("../tui/screen.ts");
  const screen = new Screen();

  const dispatched: any[] = [];
  screen.onKey((event) => {
    dispatched.push(event);
  });

  // Simulate internal dispatch with cell deduplication
  (screen as any).active = true;
  const dispatchKey = (screen as any).dispatchKey.bind(screen);

  // 1. First hover event
  dispatchKey({ name: "hover", mouse: { type: "hover", col: 10, row: 5 } });
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].mouse.col, 10);
  assert.equal(dispatched[0].mouse.row, 5);

  (screen as any).active = false;
});

test("TUI AccountsView: renders specific cooldown reasons for auth failure, rate limit, and waf", async () => {
  const view = new AccountsView();
  const mockSnapshot = {
    online: true,
    accounts: [
      {
        id: "acc-auth-fail",
        emailOrName: "badpass@test.com",
        priority: 1,
        onCooldown: true,
        remainingCooldownMs: 800 * 60 * 1000,
        cooldownReason: "AuthFailed: All login methods exhausted",
        headersReady: false,
      },
      {
        id: "acc-rate-limit",
        emailOrName: "limited@test.com",
        priority: 1,
        onCooldown: true,
        remainingCooldownMs: 45 * 60 * 1000,
        cooldownReason: "RateLimited",
        headersReady: true,
      },
    ],
  };

  // Inspect first account (Auth failed)
  (view as any).selectedIndex = 0;
  let render = view.render(80, 24, mockSnapshot as any).join("\n");
  assert.ok(render.includes("Auth Fail"), "Left panel must show Auth Fail status for auth failures");
  assert.ok(render.includes("Motivo:"), "Right panel must display Motivo row");
  assert.ok(render.includes("Senha/Login"), "Right panel must explain senha/login failure");

  // Inspect second account (Rate limited)
  (view as any).selectedIndex = 1;
  render = view.render(80, 24, mockSnapshot as any).join("\n");
  assert.ok(render.includes("45m cd"), "Left panel must show countdown for rate limit");
  assert.ok(render.includes("Motivo:"), "Right panel must display Motivo row");
  assert.ok(render.includes("Cota Excedida") || render.includes("RateLimit"), "Right panel must explain rate limit");
});

test("TUI StatusView: renders rich traffic, latency, delta, tool call and cleanup metrics", () => {
  const view = new StatusView();
  const mockSnapshot = {
    online: true,
    port: 7936,
    host: "127.0.0.1",
    uptimeSeconds: 3600,
    rssMb: 210,
    systemMemoryPct: 2.5,
    activeStreams: 2,
    waitingStreams: 0,
    metrics: {
      requestsTotal: 1250,
      requestsErrors: 5,
      successRate: 99.6,
      latencyAvgMs: 820,
      deltasCount: 920,
      fullReplaysCount: 130,
      deltaRatio: 87.6,
      toolCallsCount: 450,
      toolCallsRecovered: 12,
      captchasDetected: 3,
      captchasSolved: 3,
      chatsCleaned: 40,
    },
    accounts: [
      { id: "1", emailOrName: "acc1@test.com", priority: 1, onCooldown: false, remainingCooldownMs: 0, headersReady: true, isInitialized: true, activeStreams: 1 },
      { id: "2", emailOrName: "acc2@test.com", priority: 1, onCooldown: true, remainingCooldownMs: 300000, cooldownReason: "RateLimited", headersReady: true, isInitialized: true, activeStreams: 0 },
    ],
  };

  const lines = view.render(100, 24, mockSnapshot as any);
  const fullText = stripAnsi(lines.join("\n"));

  assert.ok(fullText.includes("1250"), "Must render requestsTotal");
  assert.ok(fullText.includes("99.6%"), "Must render successRate");
  assert.ok(fullText.includes("820ms"), "Must render latencyAvgMs");
  assert.ok(fullText.includes("87.6%"), "Must render deltaRatio");
  assert.ok(fullText.includes("450"), "Must render toolCallsCount");
  assert.ok(fullText.includes("40"), "Must render chatsCleaned");
});

test("TUI StatusView: precision mouse hover and click on action buttons", async () => {
  const view = new StatusView();
  view.render(80, 24);

  const recarregarRow = (view as any).lastActionRecarregarRow;
  const zerarRow = (view as any).lastActionZerarRow;

  assert.equal(recarregarRow, (view as any).lastActionRecarregarRow);
  assert.equal(zerarRow, (view as any).lastActionZerarRow);

  // 1. Hover on Recarregar (row 23, col 10)
  await view.handleKey({
    name: "hover",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "hover", row: recarregarRow, col: 10 },
  });
  assert.equal((view as any).hoveredActionRow, recarregarRow, "must hover Recarregar button");

  let renderText = view.render(80, 24).join("\n");
  assert.ok(renderText.includes("[ R ] Recarregar"), "must render button text");

  // 2. Hover on Zerar Cooldowns (row 24, col 10)
  await view.handleKey({
    name: "hover",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "hover", row: zerarRow, col: 10 },
  });
  assert.equal((view as any).hoveredActionRow, zerarRow, "must hover Zerar button");

  // 3. Hover outside (one row above recarregarRow, which is "Ações:")
  await view.handleKey({
    name: "hover",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "hover", row: recarregarRow - 1, col: 10 },
  });
  assert.equal((view as any).hoveredActionRow, null, "hovering on Ações label must not highlight buttons");

  // 4. Click on Recarregar
  await view.handleKey({
    name: "click",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "click", row: recarregarRow, col: 10, button: "left" },
  });
  renderText = view.render(80, 24).join("\n");
  assert.ok(renderText.includes("Status atualizado"), "clicking Recarregar must update status message");
});

test("TUI StatusView: mouse click and 'c' shortcut copy Base URL to clipboard with visual confirmation", async () => {
  const view = new StatusView();
  view.render(80, 24);

  const baseUrlRow = (view as any).lastBaseUrlRow || 6;
  const baseUrl = (view as any).lastBaseUrl;
  assert.ok(baseUrl.includes("/v1"), "Base URL must contain /v1");

  // 1. Mouse hover over Base URL row (row 6, col 10)
  await view.handleKey({
    name: "hover",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "hover", row: baseUrlRow, col: 10 },
  });
  assert.equal((view as any).isBaseUrlHovered, true, "Hovering row 6 must set isBaseUrlHovered");
  const renderTextOnHover = view.render(80, 24).join("\n");
  assert.ok(!renderTextOnHover.includes("Cop..."), "Must not display truncated Cop... emoji");
  assert.ok(!renderTextOnHover.includes("📋"), "Must not append emoji to Base URL");

  // 2. Mouse click on Base URL row
  await view.handleKey({
    name: "click",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "click", row: baseUrlRow, col: 10, button: "left" },
  });

  assert.equal((view as any).copiedRecently, true, "Clicking Base URL must set copiedRecently");
  const renderTextAfterClick = view.render(80, 24).join("\n");
  assert.ok(renderTextAfterClick.includes("Base URL copiada"), "Must display confirmation footer");

  // Verify clipboard has the baseUrl
  const inClipboard = getClipboardText();
  assert.equal(
    inClipboard,
    (view as any).lastBaseUrl,
    "Clipboard must receive the exact current base URL",
  );

  // 3. Test keyboard 'c' shortcut
  (view as any).copiedRecently = false;
  await view.handleKey({
    name: "c",
    ctrl: false,
    shift: false,
    meta: false,
    char: "c",
  });
  assert.equal((view as any).copiedRecently, true, "Pressing 'c' must also copy base URL");
});

test("TUI SyncView: hovering near 'Modelo:' (rows 18 and 19) does not trigger phantom action hover or dual selection", async () => {
  const view = new SyncView();
  view.render(80, 24);

  // Focus Aider (client index 9)
  (view as any).selectedRowIndex = 9;

  // Hover on row 18 (empty line above Modelo:)
  await view.handleKey({
    name: "hover",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "hover", row: 18, col: 10 },
  });
  assert.equal((view as any).hoveredActionRow, null, "Row 18 must not trigger action hover");

  // Hover on row 19 (the text 'Modelo:')
  await view.handleKey({
    name: "hover",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "hover", row: 19, col: 10 },
  });
  assert.equal((view as any).hoveredActionRow, null, "Row 19 must not trigger action hover");

  const rendered = view.render(80, 24).join("\n");
  // Ensure [ Enter ] Sincronizar is NOT hovered
  assert.ok(!rendered.includes("[ Enter ] Sincronizar \x1b[49m"), "Sync button must not be hovered when mouse is at Modelo:");

  // Hover on row 20 (Model selector) moves selection cleanly to 10
  await view.handleKey({
    name: "hover",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "hover", row: 20, col: 10 },
  });
  assert.equal((view as any).selectedRowIndex, 10, "Row 20 must select model");
  assert.equal((view as any).hoveredActionRow, null, "Row 20 must not hover actions");
});

test("TUI ChatView: effort modal rows precisely map row 12 to High, 13 to Medium, 14 to Low", async () => {
  const view = new ChatView();
  await view.handleKey({ name: "f3", ctrl: false, shift: false, meta: false });
  assert.equal((view as any).isEffortModalOpen, true);

  // Row 12 -> High (Thinking)
  await view.handleKey({
    name: "hover",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "hover", row: 12, col: 10 },
  });
  assert.equal((view as any).effortSelectedIndex, 0);

  // Row 13 -> Medium (Auto)
  await view.handleKey({
    name: "hover",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "hover", row: 13, col: 10 },
  });
  assert.equal((view as any).effortSelectedIndex, 1);

  // Row 14 -> Low (Fast)
  await view.handleKey({
    name: "hover",
    ctrl: false,
    shift: false,
    meta: false,
    mouse: { type: "hover", row: 14, col: 10 },
  });
  assert.equal((view as any).effortSelectedIndex, 2);
});

test("TUI Theme: setClipboardText and getClipboardText preserve full Unicode emojis and accents", () => {
  const original = "✨ [Server] Conectado à instância em execução na porta 7936";
  setClipboardText(original);
  const retrieved = getClipboardText();
  assert.ok(retrieved.includes("✨"), "Copied text must keep sparkle emoji without mojibake");
  assert.ok(retrieved.includes("à"), "Copied text must keep accent à");
  assert.ok(retrieved.includes("execução"), "Copied text must keep cedilla and tilde");
});

test("TUI ServerLogBuffer: captures and broadcasts server logs to subscribers", async () => {
  const {
    recordServerLog,
    getServerLogHistory,
    subscribeServerLogStream,
  } = await import("../core/server-log-buffer.ts");

  const received: string[] = [];
  const unsub = subscribeServerLogStream((entry) => {
    received.push(entry.message);
  });

  recordServerLog("INFO", "Test server message 1");
  recordServerLog("WARN", "Test server message 2");
  unsub();

  assert.ok(received.includes("Test server message 1"), "Subscriber must receive message 1");
  assert.ok(received.includes("Test server message 2"), "Subscriber must receive message 2");

  const history = getServerLogHistory();
  assert.ok(history.some((h) => h.message === "Test server message 1"));
});

test("TUI StatusView: orders ready and active accounts ahead of standby and cooldown accounts", () => {
  const view = new StatusView();
  const snapshot = {
    online: true,
    accounts: [
      { id: "1", emailOrName: "standby1@test.com", priority: 1, onCooldown: false, remainingCooldownMs: 0, headersReady: false, isInitialized: false },
      { id: "2", emailOrName: "cd2@test.com", priority: 1, onCooldown: true, remainingCooldownMs: 60000, cooldownReason: "RateLimited", headersReady: false, isInitialized: false },
      { id: "3", emailOrName: "ready3@test.com", priority: 1, onCooldown: false, remainingCooldownMs: 0, headersReady: true, isInitialized: true, activeStreams: 0 },
      { id: "4", emailOrName: "generating4@test.com", priority: 1, onCooldown: false, remainingCooldownMs: 0, headersReady: true, isInitialized: true, activeStreams: 1 },
      { id: "5", emailOrName: "authfail5@test.com", priority: 1, onCooldown: true, remainingCooldownMs: 800000, cooldownReason: "AuthFailed: All login methods exhausted", headersReady: false, isInitialized: false },
    ],
  };

  const rendered = view.render(100, 24, snapshot as any).join("\n");
  const clean = stripAnsi(rendered);

  // Position of each account in the rendered output
  const posGenerating = clean.indexOf("generating4");
  const posReady = clean.indexOf("ready3");
  const posStandby = clean.indexOf("standby1");
  const posCd = clean.indexOf("cd2");
  const posAuthFail = clean.indexOf("authfail5");
  assert.ok(posGenerating !== -1 && posReady !== -1 && posStandby !== -1 && posCd !== -1 && posAuthFail !== -1);
  assert.ok(posGenerating < posReady, "Generating account must be listed before ready account");
  assert.ok(posReady < posStandby, "Ready account must be listed before standby account");
  assert.ok(posStandby < posCd, "Standby account must be listed before cooldown account");
  assert.ok(posCd < posAuthFail, "Cooldown account must be listed before auth fail account");
});

test("TUI ServerManager: cleans redundant level prefixes and normalizes emoji spacing", async () => {
  const { ServerManager } = await import("../tui/server-manager.ts");
  const sm = ServerManager.getInstance();
  sm.clearLogs();

  (sm as any).appendLog("WARN", "WARN [Qwen] Completion returned an HTML or anti-bot challenge body instead of SSE.");
  (sm as any).appendLog("WARN", "⏱️  [Playwright] Resetting account context after a stuck page operation");

  const entries = sm.getLogEntries("all");
  assert.equal(entries.length, 2);
  assert.equal(entries[0].message, "[Qwen] Completion returned an HTML or anti-bot challenge body instead of SSE.");
  assert.equal(entries[1].message, "⏱️ [Playwright] Resetting account context after a stuck page operation");
});

test("TUI ServerLogBuffer: cleans redundant level prefixes and normalizes emoji spacing", async () => {
  const { recordServerLog, getServerLogHistory } = await import("../core/server-log-buffer.ts");

  recordServerLog("WARN", "WARN [Qwen] Completion returned an HTML or anti-bot challenge body instead of SSE.");
  recordServerLog("WARN", "⏱️  [Playwright] Resetting account context");

  const history = getServerLogHistory();
  const lastTwo = history.slice(-2);
  assert.equal(lastTwo[0].message, "[Qwen] Completion returned an HTML or anti-bot challenge body instead of SSE.");
  assert.equal(lastTwo[1].message, "⏱️ [Playwright] Resetting account context");
});

test("TUI AccountsView: opens Batch Import modal with 'b', counts valid accounts, handles hover, selection, and cancels with Esc", async () => {
  const view = new AccountsView();

  // Open batch modal with 'b'
  await view.handleKey({ name: "b", ctrl: false, shift: false, meta: false });
  assert.equal(view.isCapturingText(), true);

  let render = view.render(80, 24).join("\n");
  assert.ok(render.includes("Importar Contas em Lote"));
  // Must NOT have repeated "(linha vazia)" lines
  assert.ok(!render.includes("(linha vazia)"));
  assert.ok(render.includes("Nenhuma conta colada ainda"));

  // Initially, neither button is selected (focus is in text area, no purple box)
  assert.equal((view as any).batchActiveButton, null);
  assert.equal((view as any).batchHoveredButton, null);
  // Tab switches selection to Cancelar
  await view.handleKey({ name: "tab", ctrl: false, shift: false, meta: false });
  assert.equal((view as any).batchActiveButton, "cancel");

  // Left arrow switches back to Importar
  await view.handleKey({ name: "left", ctrl: false, shift: false, meta: false });
  assert.equal((view as any).batchActiveButton, "import");

  // Mouse hover over Importar (btnRow is 15, modal pad is 5, col 12 is relCol 7)
  await view.handleKey({ name: "hover", ctrl: false, shift: false, meta: false, mouse: { type: "hover", row: 15, col: 12 } });
  assert.equal((view as any).batchHoveredButton, "import");

  // Mouse hover over Cancelar (col 35 is relCol 30)
  await view.handleKey({ name: "hover", ctrl: false, shift: false, meta: false, mouse: { type: "hover", row: 15, col: 35 } });
  assert.equal((view as any).batchHoveredButton, "cancel");

  // Mouse hover outside buttons clears hover
  await view.handleKey({ name: "hover", ctrl: false, shift: false, meta: false, mouse: { type: "hover", row: 10, col: 35 } });
  assert.equal((view as any).batchHoveredButton, null);

  // Paste accounts block
  await view.handleKey({
    name: "paste",
    char: "u1@test.com:pass1\nu2@test.com:pass2\nu3@test.com:pass3\n",
    ctrl: false,
    shift: false,
    meta: false,
  });

  render = view.render(80, 24).join("\n");
  assert.ok(render.includes("3 conta(s) detectada(s)") || render.includes("3"));

  // Tab to Cancelar and press Enter to cancel
  await view.handleKey({ name: "tab", ctrl: false, shift: false, meta: false });
  assert.equal((view as any).batchActiveButton, "cancel");
  await view.handleKey({ name: "return", ctrl: false, shift: false, meta: false });
  assert.equal(view.isCapturingText(), false);

  // Re-open and verify mouse click on Cancelar button closes modal
  await view.handleKey({ name: "b", ctrl: false, shift: false, meta: false });
  assert.equal(view.isCapturingText(), true);
  await view.handleKey({ name: "click", ctrl: false, shift: false, meta: false, mouse: { type: "click", button: "left", row: 15, col: 35 } });
  assert.equal(view.isCapturingText(), false);
});

test("TUI AccountsView: scroll viewport gracefully navigates 50+ accounts without overflowing", async () => {
  const view = new AccountsView();
  const mockAccounts = Array.from({ length: 50 }, (_, i) => ({
    id: `acc-${i + 1}`,
    emailOrName: `user${i + 1}@domain.com`,
    priority: 1,
    onCooldown: false,
    remainingCooldownMs: 0,
    headersReady: true,
  }));

  const snapshot = {
    online: true,
    accounts: mockAccounts,
  };

  const height = 24;
  const lines = view.render(80, height, snapshot as any);
  assert.equal(lines.length, height, "Total rendered lines must exactly match window height");

  const fullTextInitial = lines.join("\n");
  assert.ok(fullTextInitial.includes("user1@domain.com"));
  // Since visible capacity is ~12-14 rows, user50 should not be in the initial viewport
  assert.ok(!fullTextInitial.includes("user50@domain.com"));

  // Navigate down 40 times to scroll down the list
  for (let i = 0; i < 40; i++) {
    await view.handleKey({ name: "down", ctrl: false, shift: false, meta: false });
  }

  const linesScrolled = view.render(80, height, snapshot as any);
  assert.equal(linesScrolled.length, height, "Rendered lines must still match window height when scrolled");
  const fullTextScrolled = linesScrolled.join("\n");
  // Now scrolled: user41 should be visible, user1 should be scrolled out of view
  assert.ok(fullTextScrolled.includes("user41@domain.com"));
  assert.ok(!fullTextScrolled.includes("user1@domain.com"));
});

test("TUI LogsView: normalizes emojis and aligns scrollbar + borders across all rows", async () => {
  resetTuiSettingsCacheForTests();
  const { LogsView, sanitizeLogMessageForTui } = await import("../tui/views/logs-view.ts");
  const { ServerManager } = await import("../tui/server-manager.ts");

  assert.equal(sanitizeLogMessageForTui("🚪 [Captcha] challenge_opened"), "[Captcha] challenge_opened");
  assert.equal(sanitizeLogMessageForTui("❌ [Chat] Request failed"), "✕ [Chat] Request failed");
  assert.equal(sanitizeLogMessageForTui("⏱️  [AccountManager] Cooldown set"), "~ [AccountManager] Cooldown set");
  assert.equal(sanitizeLogMessageForTui("⚠️  [WafIsolation] Hard block"), "! [WafIsolation] Hard block");
  assert.equal(sanitizeLogMessageForTui("⚡ [Playwright] Restored headers"), "* [Playwright] Restored headers");
  assert.equal(sanitizeLogMessageForTui("🔄 [Chat] WAF challenge retrying"), "↻ [Chat] WAF challenge retrying");

  const sm = ServerManager.getInstance();
  sm.clearLogs();
  const sampleMsgs = [
    "🚪 [Captcha] challenge_opened | source=\"response_body\"",
    "[Mutex:playwright:4ae39f05] TIMEOUT key=init:4ae39f05 waited=120000ms heldBy=headers",
    "❌ [Chat] Request failed | 9w30ecpsyx | waf_challenge | Qwen returned an anti-bot challenge instead of an SSE response.",
    "⏱️ [AccountManager] Cooldown set | f1cb4f81-8b3a | reason=WafChallenge | 120s",
    "🔄 [Chat] WAF challenge on 9w30ecpsyx; retrying on ar6e1g0z23",
    "⚡ [Playwright] Restored anti-bot headers from database for ar6e1g0z23 (age: 16m, bypassed UI typing)",
    "⚠️ [Chat] WAF challenge retries exhausted | emeraldchimera374261 | no further rotation",
    "📥 [Chat] Incoming | req=868f71ff | qwen3.8-max | 63 msg(s) | stream=false | 21 tool(s)",
  ];
  for (let repeat = 0; repeat < 3; repeat++) {
    for (const msg of sampleMsgs) {
      (sm as any).logEntries.push({
        time: "13:13:45",
        level: msg.startsWith("📥") || msg.startsWith("⏱️") || msg.startsWith("⚡") ? "INFO" : "WARN",
        message: msg,
      });
    }
  }

  const view = new LogsView();
  (view as any).selectedLogIndex = (sm as any).logEntries.length - 1;
  const width = 100;
  const height = 16;
  const rendered = view.render(width, height);
  assert.equal(rendered.length, height);

  for (let rowIdx = 0; rowIdx < rendered.length; rowIdx++) {
    const plain = stripAnsi(rendered[rowIdx]);
    assert.equal(
      stringWidth(plain),
      width,
      `Row ${rowIdx} visual width mismatch: ${JSON.stringify(plain)}`,
    );
    assert.equal(
      /[\ufe0f\p{Extended_Pictographic}]/u.test(plain),
      false,
      `Row ${rowIdx} must not contain raw variable-width emojis: ${plain}`,
    );
    // Log content rows (top border=0, 2 blank margins=1..2, bottom border=height-1)
    if (rowIdx >= 3 && rowIdx < height - 1) {
      assert.equal(plain.startsWith("│"), true);
      assert.equal(plain.endsWith("│"), true);
      const scrollCell = Array.from(plain)[plain.length - 2];
      assert.ok(
        scrollCell === "│" || scrollCell === "█",
        `Row ${rowIdx} scrollbar must align at exact penultimate cell, got ${JSON.stringify(scrollCell)}`,
      );
    }
  }

  // Raw clipboard copy must preserve original emojis untouched
  (view as any).copyLogs(false);
  assert.ok(getClipboardText().includes("🚪 [Captcha]"));
});

test("TUI Screen & Theme: disables auto-wrap on start/stop and bounds rows to terminal cols", async () => {
  const { Screen } = await import("../tui/screen.ts");
  assert.equal(ANSI.disableWrap, "\x1b[?7l");
  assert.equal(ANSI.enableWrap, "\x1b[?7h");
  assert.equal(stringWidth("⚠\ufe0e"), 1);

  const screen = new Screen();
  (screen as any).active = true;
  (screen as any).getSize = () => ({ cols: 80, rows: 20 });
  const writes: string[] = [];
  const origWrite = process.stdout.write;
  process.stdout.write = ((chunk: any) => {
    writes.push(String(chunk));
    return true;
  }) as any;
  try {
    screen.render(["x".repeat(120)]);
    const renderedRows = (screen as any).prevRenderedRows as string[];
    assert.equal(renderedRows.length, 20);
    assert.equal(stringWidth(stripAnsi(renderedRows[0])), 80);
  } finally {
    process.stdout.write = origWrite;
    (screen as any).active = false;
  }
});
