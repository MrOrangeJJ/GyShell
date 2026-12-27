/**
 * The jump of a file or monitor panel to the server of a terminal panel, as it is used: when it is offered, where it
 * leads with several panels, and what it leaves alone.
 */
import { runWorkspaceCases, type Workspace } from "./testing/workspaceHarness";

const cases = (workspace: Workspace) => {
  const { wait, list, setUp, panelOf, element, shown, tab, click } = workspace;
  const buttons = (kind: string, index = 0) => [...element(kind, index).querySelectorAll<HTMLButtonElement>(".panel-tab-sync-button")];
  const offered = (kind: string, index = 0) => buttons(kind, index)[0]?.getAttribute("aria-label") ?? null;
  const splitOff = async (kind: string, id: string, direction = "bottom") => {
    const from = workspace.store.layout.getPanelIdsByKind(kind).find((panel: string) => workspace.store.layout.getPanelTabIds(panel).includes(id));
    workspace.store.layout.splitTabToDirection({ kind, tabId: id, sourcePanelId: from }, from, direction);
    await wait(200);
    if (!workspace.store.layout.getPanelIdsByKind(kind).some((panel: string) => workspace.store.layout.getPanelTabIds(panel).join() === id)) throw new Error(`${id} was not split off`);
  };

  return {
    async oneClick() {
      await setUp(["web", "db", "api"]);
      const inStep = [offered("filesystem"), offered("monitor")];
      await click(tab("terminal", "db"));
      const outOfStep = [offered("filesystem"), offered("monitor")];
      const movesKeyboard = await click(buttons("filesystem")[0]);
      return { inStep, outOfStep, movesKeyboard, after: [shown("filesystem"), offered("filesystem")], monitor: [shown("monitor"), offered("monitor")], terminal: shown("terminal") };
    },
    async sameServerIsInStep() {
      await setUp(["web", "web-2", "db"]);
      await click(tab("terminal", "web-2"));
      return [offered("filesystem"), offered("monitor")];
    },
    async staysAsArranged() {
      await setUp(["web", "db", "api"]);
      await click(tab("filesystem", "db"));
      await click(tab("monitor", "api"));
      const arranged = ["terminal", "filesystem", "monitor"].map((kind) => shown(kind));
      workspace.store.reconcileTerminalTabs(list(["web", "db", "api", "new"], ["api"]));
      await wait();
      const afterUpdate = ["terminal", "filesystem", "monitor"].map((kind) => shown(kind));
      workspace.store.reconcileTerminalTabs(list(["web", "api", "new"], ["api"]));
      await wait();
      return { arranged, afterUpdate, afterClose: shown("filesystem") };
    },
    async severalTerminalPanels() {
      await setUp(["web", "db", "api", "log"], ["terminal", "filesystem"]);
      await splitOff("terminal", "db");
      await splitOff("terminal", "api", "left");
      await click(tab("filesystem", "log"));
      const titles = () => buttons("filesystem").map((button) => button.getAttribute("aria-label"));
      const use = async (index: number) => {
        element("terminal", index).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        await wait();
      };
      const order = workspace.store.layout.getPanelIdsByKind("terminal").map((id: string) => workspace.store.layout.getPanelActiveTabId(id));
      await use(order.indexOf("db"));
      const inDb = titles();
      await use(order.indexOf("api"));
      const inApi = titles();
      await click(buttons("filesystem")[1]);
      const menu = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")];
      const rows = menu.map((row) => row.textContent);
      await click(menu.find((row) => row.innerText.includes("T web"))!);
      return { inDb, inApi, rows, picked: shown("filesystem"), menuGone: !document.querySelector("[role=menuitem]"), next: titles()[0] };
    },
    async severalFilePanels() {
      await setUp(["web", "db", "api"], ["terminal", "filesystem"]);
      await splitOff("filesystem", "db");
      const first = workspace.store.layout.getPanelIdsByKind("filesystem").findIndex((id: string) => workspace.store.layout.getPanelTabIds(id).includes("web"));
      const second = 1 - first;
      await click(tab("filesystem", "web", first));
      await click(tab("terminal", "db"));
      const paired = [offered("filesystem", first), offered("filesystem", second)];
      await click(tab("terminal", "api"));
      const fetching = offered("filesystem", second);
      await click(buttons("filesystem", second)[0]);
      return { paired, fetching, shown: [shown("filesystem", first), shown("filesystem", second)] };
    },
    async shownTabIsInSight() {
      await setUp(["web", ...Array.from({ length: 40 }, (_, index) => `srv${index}`)]);
      const inSight = (kind: string, id: string) => {
        const bar = tab(kind, id).parentElement!.getBoundingClientRect();
        const own = tab(kind, id).getBoundingClientRect();
        return own.left >= bar.left - 1 && own.right <= bar.right + 1;
      };
      const before = [inSight("filesystem", "srv39"), inSight("monitor", "srv39")];
      await click(tab("terminal", "srv39"));
      await click(buttons("filesystem")[0]);
      await click(buttons("monitor")[0]);
      return { before, after: [inSight("filesystem", "srv39"), inSight("monitor", "srv39")] };
    },
    async byKeyboard() {
      await setUp(["web", "db"]);
      await click(tab("terminal", "db"));
      const button = buttons("filesystem")[0];
      button.focus();
      button.click(); // as Enter and Space do: a click without a press
      await wait();
      return { shown: shown("filesystem"), keyboardOn: document.activeElement === tab("filesystem", "db") };
    },
    async everyWayToUseATerminal() {
      await setUp(["web", "db", "log"], ["terminal", "filesystem"]);
      await splitOff("terminal", "db");
      await click(tab("filesystem", "log"));
      const at = (id: string) => workspace.store.layout.getPanelIdsByKind("terminal").findIndex((panel: string) => workspace.store.layout.getPanelTabIds(panel).includes(id));
      const label = () => offered("filesystem");
      tab("terminal", "web", at("web")).focus();
      await wait();
      const byFocus = label();
      // shown from elsewhere: the Tab List, a command in a chat
      workspace.store.layout.setPanelActiveTab(panelOf("terminal", at("db")), "db");
      await wait();
      return { byFocus, byShowing: label() };
    },
    async menuByKeyboard() {
      await setUp(["web", "db", "log"], ["terminal", "filesystem"]);
      await splitOff("terminal", "db");
      await click(tab("filesystem", "log"));
      const chevron = () => buttons("filesystem")[1];
      const rows = () => [...document.querySelectorAll<HTMLElement>("[role=menuitem]")];
      chevron().focus();
      chevron().click();
      await wait();
      rows()[0].click();
      await wait(150);
      const picked = shown("filesystem");
      const keyboardOnTab = document.activeElement === tab("filesystem", picked);
      // its choices go while it is open, and come back
      await click(tab("filesystem", "log"));
      await click(chevron());
      const opened = rows().length;
      const { tree } = workspace.store.layout;
      workspace.store.reconcileTerminalTabs(list(["web", "log"]));
      await wait();
      workspace.store.reconcileTerminalTabs(list(["web", "db", "log"]));
      workspace.store.layout.tree = tree;
      await wait(150);
      return { keyboardOnTab, opened, offeredAgain: buttons("filesystem").length, openAgain: rows().length };
    },
    async scrolledByTheUser() {
      await setUp(["web", ...Array.from({ length: 40 }, (_, index) => `srv${index}`)], ["terminal", "filesystem"]);
      const bar = tab("filesystem", "web").parentElement!;
      const resize = async (width: string) => { element("filesystem").style.width = width; await wait(120); };
      await click(tab("filesystem", "srv39"));
      // As a splitter is dragged: a mouse moves more often than the page is drawn, so the bar is narrower again by the
      // time the scroll event of the last step comes.
      let width = 520;
      await new Promise<void>((resolve) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => {
          width -= 1;
          element("filesystem").style.width = `${width}px`;
          const next = performance.now() + 2;
          while (performance.now() < next);
          if (width > 300) channel.port2.postMessage(null);
          else resolve();
        };
        channel.port2.postMessage(null);
      });
      await wait(120);
      const own = tab("filesystem", "srv39").getBoundingClientRect();
      const followsNarrowing = own.right <= bar.getBoundingClientRect().right + 1;
      bar.scrollLeft = 700;
      await wait();
      await resize("");
      return { followsNarrowing, left: bar.scrollLeft };
    },
    async withoutTerminalPanel() {
      await setUp(["web", "db"], ["filesystem", "monitor"]);
      await click(tab("filesystem", "db"));
      return [offered("filesystem"), offered("monitor")];
    },
  };
};

const to = (tab: string): string => `Switch to T ${tab}, as in the terminal`;
runWorkspaceCases("panel tab sync", cases, (check) => {
  check("oneClick", "one click brings the terminal's server into this panel only, and the button goes", {
    inStep: [null, null],
    outOfStep: [to("db"), to("db")],
    movesKeyboard: false,
    after: ["db", null],
    monitor: ["web", to("db")],
    terminal: "db",
  });
  check("sameServerIsInStep", "another tab of the same server is no reason to offer it", [null, null]);
  check("staysAsArranged", "panels keep the servers they show when the list of terminals changes", {
    arranged: ["web", "db", "api"],
    afterUpdate: ["web", "db", "api"],
    afterClose: "api", // the tab used last: its own is gone
  });
  check("severalTerminalPanels", "the terminal panel used last is one click away, the others are in the menu", {
    inDb: [to("db"), "Servers of the other terminal panels"],
    inApi: [to("api"), "Servers of the other terminal panels"],
    rows: ["T apia@api", "T weba@web", "T dba@db"],
    picked: "web",
    menuGone: true,
    next: to("api"),
  });
  check("severalFilePanels", "panels paired side by side are left alone; a tab another panel holds in the back is fetched", {
    paired: [null, null],
    fetching: to("api"),
    shown: ["web", "api"],
  });
  check("shownTabIsInSight", "the tab that was jumped to is scrolled into sight", {
    before: [false, false],
    after: [true, true],
  });
  check("byKeyboard", "by keyboard the focus goes on to the tab that is shown now", { shown: "db", keyboardOn: true });
  check("everyWayToUseATerminal", "a terminal panel counts as used when it gets the keyboard, and when a tab is brought up in it", {
    byFocus: to("web"),
    byShowing: to("db"),
  });
  check("menuByKeyboard", "after a choice by keyboard the shown tab has the focus, and a menu whose choices went stays closed", {
    keyboardOnTab: true,
    opened: 2,
    offeredAgain: 2,
    openAgain: 0,
  });
  check("scrolledByTheUser", "a narrower bar keeps the shown tab in sight, but not when the user has scrolled on", {
    followsNarrowing: true,
    left: 700,
  });
  check("withoutTerminalPanel", "a window without a terminal panel offers nothing", [null, null]);
});
