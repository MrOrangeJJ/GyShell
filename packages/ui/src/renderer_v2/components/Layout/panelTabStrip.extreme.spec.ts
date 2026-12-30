/**
 * More tabs than a panel's header has room for: they can be scrolled, are in the list behind the stack, and the shown
 * one is found again. With Chromium's own mouse and keyboard input.
 */
import { runWorkspaceCases, type Workspace } from "./testing/workspaceHarness";

const cases = (workspace: Workspace) => {
  const { wait, setUp, element, shown, tab, mouse, keyboard } = workspace;
  const many = (count: number) => Array.from({ length: count }, (_, index) => `srv${index}`);
  const bar = (kind = "terminal") => element(kind).querySelector<HTMLElement>(".panel-tab-strip-bar")!;
  const stack = (kind = "terminal") => element(kind).querySelector<HTMLElement>(".gyshell-compact-tab-stack-toggle");
  const menu = () => document.querySelector<HTMLElement>(".gyshell-compact-tab-menu");
  const rows = () => [...document.querySelectorAll<HTMLElement>(".gyshell-compact-tab-option")];
  const cursors = () => rows().filter((row) => row.classList.contains("is-cursor")).map((row) => row.dataset.layoutTabId);
  /** Lengths are whole pixels, positions are not on every display. */
  const isAbout = (value: number, expected: number) => Math.abs(value - expected) <= 1;
  const thumb = (of: Element) => of.querySelector<HTMLElement>(".overlay-scrollbar-thumb")!;
  /** In the bar, and not under the end where the tabs fade out. */
  const isClear = (id: string) => {
    const own = tab("terminal", id).getBoundingClientRect();
    const at = bar().getBoundingClientRect();
    const [before, after] = ["before", "after"].map((end) => parseFloat(getComputedStyle(bar()).getPropertyValue(`--fade-${end}`)));
    return own.left >= at.left + before - 1 && own.right <= at.right - after + 1;
  };
  const fades = () => ["before", "after"].filter((end) => bar().classList.contains(`has-more-${end}`)).join();
  const order = () => [...bar().children].map((own) => (own as HTMLElement).dataset.layoutTabId);
  /** Drags the element and drops it on what is at the point, as Chromium reports it. */
  const dropAt = async (from: HTMLElement, [clientX, clientY]: [number, number]) => {
    const dataTransfer = new DataTransfer();
    const send = (type: string, to: Element) => to.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer, clientX, clientY }));
    send("dragstart", from);
    await wait();
    const target = document.elementFromPoint(clientX, clientY)!;
    send("dragover", target);
    await wait();
    const indicator = document.querySelector(".gyshell-layout-tab-insert-indicator")!.getBoundingClientRect();
    const tabs = target.closest(".panel")!.querySelector(".panel-tab-strip-bar")!.getBoundingClientRect();
    send("drop", target);
    send("dragend", from);
    await wait();
    return target.closest(".gyshell-compact-tab-stack-toggle") !== null && indicator.right >= tabs.left && indicator.left <= tabs.right;
  };
  const resize = async (width: number) => {
    element("terminal").style.width = `${width}px`;
    await wait(40);
  };

  return {
    async wheel() {
      await setUp(many(40), ["terminal", "filesystem"], "expanded");
      const at: number[] = [];
      for (const [x, y] of [[0, 300], [0, -100], [60, 0], [0, -9000], [0, 90000]]) {
        await mouse.wheel(bar(), x, y);
        at.push(bar().scrollLeft);
      }
      bar().scrollLeft = 0;
      for (let step = 0; step < 50; step += 1) bar().dispatchEvent(new WheelEvent("wheel", { deltaY: 0.4, cancelable: true }));
      const slowly = isAbout(bar().scrollLeft, 20);
      return { downGoesOn: at[0] > 0, upGoesBack: at[1] < at[0], sidewaysStill: at[2] > at[1], first: at[3], isAtLast: isAbout(at[4], bar().scrollWidth - bar().clientWidth), slowly, shown: shown("terminal") };
    },
    async tabsBeforeItGo() {
      await setUp(many(40), ["terminal", "filesystem"], "expanded");
      const show = async (id: string) => {
        workspace.store.layout.setPanelActiveTab(workspace.panelOf("terminal"), id);
        await wait();
      };
      const keep = async (from: number) => {
        workspace.store.reconcileTerminalTabs(workspace.list(many(40).slice(from)));
        await wait(150);
      };
      await show("srv30");
      await keep(10);
      const stays = isClear("srv30");
      await show("srv39");
      workspace.store.reconcileTerminalTabs(workspace.list(many(41).slice(10)));
      await wait(150);
      const staysClear = fades().includes("after") && isClear("srv39");
      await mouse.wheel(bar(), 0, -90000);
      await keep(12);
      return { stays, staysClear, scrolledOn: bar().scrollLeft };
    },
    async wholeTabsUnderTheLine() {
      await setUp(many(14), ["terminal", "filesystem"], "expanded");
      await mouse.move(bar());
      const line = thumb(element("terminal")).getBoundingClientRect();
      const { left, width } = tab("terminal", "srv1").getBoundingClientRect();
      const at: [number, number] = [left + width / 2, line.top + line.height / 2];
      const isUnderTheLine = line.width > 0 && at[0] > line.left && at[0] < line.right;
      const top = document.elementFromPoint(...at)?.closest<HTMLElement>("[data-layout-tab-id]")?.dataset.layoutTabId;
      await mouse.clickAt(at);
      return { isUnderTheLine, top, shown: shown("terminal") };
    },
    async dropsOnTheStack() {
      await setUp(many(40), ["terminal", "filesystem"], "expanded");
      const hitsStack = [await dropAt(tab("terminal", "srv2"), mouse.centerOf(stack()!))];
      const first = order()[0];
      // scrolled on, it comes before the first tab that is to be seen: the one under the stack is not
      const { left } = bar().getBoundingClientRect();
      bar().scrollLeft = mouse.centerOf(tab("terminal", "srv5"))[0] - left + 4;
      await wait();
      const next = [...bar().children].find((own) => mouse.centerOf(own)[0] > left) as HTMLElement;
      hitsStack.push(await dropAt(tab("terminal", "srv39"), mouse.centerOf(stack()!)));
      return { hitsStack, first, isBeforeTheFirstSeen: order()[order().indexOf("srv39") + 1] === next.dataset.layoutTabId, panels: workspace.store.layout.getPanelIdsByKind("terminal").length };
    },
    async listRowsInUse() {
      await setUp(many(40), ["terminal", "filesystem"], "expanded");
      await mouse.click(stack()!);
      await mouse.move(rows()[3]);
      const close = rows()[3].querySelector(".gyshell-compact-tab-option-close")!.getBoundingClientRect();
      const lastPixel = document.elementFromPoint(close.right - 1, close.top + close.height / 2);
      const [clientX, clientY] = mouse.centerOf(rows()[6]);
      const dataTransfer = new DataTransfer();
      const drag = (type: string, row: Element) => row.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer, clientX, clientY }));
      drag("dragstart", rows()[1]);
      await wait();
      drag("dragover", rows()[6]);
      await wait();
      const indicator = document.querySelector(".gyshell-layout-tab-insert-indicator")!;
      const zOf = (own: Element) => Number(getComputedStyle(own).zIndex);
      const isIndicatorOnTop = zOf(indicator) > zOf(menu()!);
      drag("dragend", rows()[1]);
      return { closesAtItsLastPixel: lastPixel?.closest(".gyshell-compact-tab-option-close") !== null, isIndicatorOnTop };
    },
    async foundByAddress() {
      await setUp(many(20), ["terminal", "filesystem"], "expanded");
      const { terminals } = workspace.list(many(20));
      Object.assign(terminals[5], { title: "production web frontend", monitorIdentity: "ssh://deploy@ec2-13-250-11-22.ap-southeast-1.compute.amazonaws.com:2222" });
      Object.assign(terminals[7], { title: "生产数据库", monitorIdentity: "ssh://deploy@ec2-13-250-11-23.ap-southeast-1.compute.amazonaws.com:22" });
      Object.assign(terminals[6], { title: "web", monitorIdentity: "ssh://root@10.20.30.41:2222" });
      workspace.store.reconcileTerminalTabs({ terminals });
      await wait();
      await mouse.click(stack()!);
      const look = (row: Element) => {
        const [label, detail] = ["label", "detail"].map((part) => row.querySelector(`.gyshell-compact-tab-option-${part}`)!);
        const isMarkSeen = detail.querySelector("mark")!.getBoundingClientRect().right <= detail.getBoundingClientRect().right + 1;
        return { titleHasRoom: label.scrollWidth <= label.clientWidth || label.clientWidth >= 60, isMarkSeen };
      };
      await keyboard.type("southeast");
      const long = rows().map(look);
      const chinese = rows()[1].querySelector(".gyshell-compact-tab-option-label")!;
      const isChineseWhole = chinese.scrollWidth <= chinese.clientWidth;
      await keyboard.press("Escape");
      await keyboard.type("2222");
      return { long, isChineseWhole, both: rows().map(look), short: rows()[1].querySelector(".gyshell-compact-tab-option-detail")!.textContent };
    },
    async filterAfterScrolling() {
      await setUp(many(40), ["terminal", "filesystem"], "expanded");
      await mouse.click(stack()!);
      await mouse.drag(thumb(menu()!), [0, 200]);
      await keyboard.type("srv");
      const list = menu()!.querySelector(".gyshell-compact-tab-list")!.getBoundingClientRect();
      const cursor = rows().find((row) => row.classList.contains("is-cursor"))!.getBoundingClientRect();
      return { cursor: cursors(), isInSight: cursor.top >= list.top - 1 && cursor.bottom <= list.bottom + 1 };
    },
    async closingSeveralFromTheList() {
      await setUp(many(20), ["terminal", "filesystem"], "expanded");
      await mouse.click(stack()!);
      const typing = () => document.activeElement === menu()?.querySelector("input");
      const seen: unknown[] = [];
      for (const answer of [".gy-confirm-footer button:first-child", ".gy-confirm-footer button:last-child"]) {
        await mouse.move(rows()[3]);
        await mouse.click(rows()[3].querySelector(".gyshell-compact-tab-option-close")!);
        const asks = document.querySelector('[aria-modal="true"]') !== null;
        await mouse.click(document.querySelector(answer)!);
        seen.push({ asks, open: menu() !== null, typing: typing() });
      }
      return seen;
    },
    async oneWideTab() {
      await setUp(["a-server-with-a-long-name"], ["terminal", "filesystem"], "expanded");
      await resize(170);
      return { isCutOff: bar().scrollWidth > bar().clientWidth, stack: stack() !== null };
    },
    async listThatIsNoLongerNeeded() {
      const seen: unknown[] = [];
      for (const kind of ["terminal", "chat"]) {
        await setUp(many(12), [kind, "filesystem"], "expanded");
        element(kind).style.width = "500px";
        await wait();
        await mouse.click(stack(kind)!);
        const typing = document.activeElement === menu()!.querySelector("input");
        for (const id of many(12).slice(3)) kind === "chat" ? workspace.store.chat.closeSession(id) : workspace.store.reconcileTerminalTabs(workspace.list(many(3)));
        await wait(150);
        seen.push({ typing, closed: menu() === null && stack(kind) === null, keyboardStays: element(kind).contains(document.activeElement) });
      }
      return seen;
    },
    async stackThatIsNoLongerNeeded() {
      await setUp(many(12), ["filesystem", "monitor"], "expanded");
      element("filesystem").style.width = "500px";
      await wait();
      await mouse.click(stack("filesystem")!);
      await keyboard.press("Escape");
      const onStack = document.activeElement === stack("filesystem");
      workspace.store.reconcileTerminalTabs(workspace.list(many(3)));
      await wait(150);
      const keyboardOnShown = document.activeElement === tab("filesystem", shown("filesystem"));
      workspace.store.reconcileTerminalTabs(workspace.list(many(12)));
      await wait(150);
      return { onStack, keyboardOnShown, listComesBack: menu() !== null };
    },
    async chosenTabHasTheKeyboard() {
      await setUp(many(20), ["filesystem", "monitor"], "expanded");
      const seen: boolean[] = [];
      for (const kind of ["filesystem", "monitor"]) {
        await mouse.click(stack(kind)!);
        await keyboard.type("srv17");
        await keyboard.press("Enter");
        seen.push(shown(kind) === "srv17" && document.activeElement === tab(kind, "srv17"));
      }
      return seen;
    },
    async wheelWithRoomForAll() {
      await setUp(many(2), ["terminal", "filesystem"], "expanded");
      const taken: boolean[] = [];
      bar().parentElement!.addEventListener("wheel", (event) => taken.push(event.defaultPrevented));
      await mouse.wheel(bar(), 0, 300);
      return { taken, stack: stack() !== null, fades: fades() };
    },
    async fadesWhereTabsGoOn() {
      await setUp(many(40), ["terminal", "filesystem"], "expanded");
      const at = [fades()];
      await mouse.wheel(bar(), 0, 300);
      at.push(fades());
      await mouse.wheel(bar(), 0, 90000);
      at.push(fades());
      return at;
    },
    async stackComesOnce() {
      await setUp(many(6), ["terminal", "filesystem"], "expanded");
      let changes = 0;
      const observer = new MutationObserver(() => (changes += 1));
      observer.observe(element("terminal").querySelector(".panel-tab-strip")!, { childList: true });
      const widths = Array.from({ length: 51 }, (_, index) => 780 - index * 8);
      const withStack = async (order: number[]) => {
        const found: number[] = [];
        for (const width of order) {
          await resize(width);
          if (stack()) found.push(width);
        }
        return found;
      };
      const narrowing = await withStack(widths);
      const cameWith = changes;
      const widening = await withStack([...widths].reverse());
      observer.disconnect();
      return { atFirst: narrowing.includes(780), atLast: narrowing.includes(380), cameWith, wentWith: changes - cameWith, atTheSameWidths: narrowing.reverse().join() === widening.join(), height: element("terminal").querySelector(".panel-tab-strip")!.getBoundingClientRect().height };
    },
    async anyTabByTheList() {
      await setUp(many(40), ["terminal", "filesystem"], "expanded");
      const count = stack()!.textContent;
      await mouse.click(stack()!);
      const open = { cursor: cursors(), typing: document.activeElement === menu()!.querySelector("input") };
      const width = menu()!.offsetWidth;
      await keyboard.type("srv37");
      const found = { rows: rows().map((row) => row.dataset.layoutTabId), status: menu()!.querySelector(".search-field-status")!.textContent, sameWidth: menu()!.offsetWidth === width };
      await keyboard.press("Enter");
      const chosen = { shown: shown("terminal"), closed: menu() === null, clear: isClear("srv37") };
      // scrolled on to look for another one: the shown one is still in the list, and choosing it brings it back
      await mouse.wheel(bar(), 0, -90000);
      const away = isClear("srv37");
      await mouse.click(stack()!);
      const cursor = cursors();
      await keyboard.press("Enter");
      return { count, open, found, chosen, away, cursor, back: isClear("srv37") };
    },
    async listAboveTheHeader() {
      const root = document.getElementById("root")!;
      const topBar = document.body.appendChild(document.createElement("div"));
      topBar.className = "topbar";
      topBar.style.cssText = "position: fixed; top: 0; height: 38px";
      root.style.marginTop = "300px"; // the lower panel ends below the window
      await setUp(many(40), ["terminal", "filesystem"], "expanded");
      const { layout } = workspace.store;
      const panel = workspace.panelOf("terminal");
      layout.splitTabToDirection({ kind: "terminal", tabId: "srv39", sourcePanelId: panel }, panel, "top");
      await wait(200);
      const trigger = [...document.querySelectorAll<HTMLElement>(".panel-terminal .gyshell-compact-tab-stack-toggle")].at(-1)!;
      await mouse.click(trigger);
      const place = () => {
        const { top, bottom } = menu()!.getBoundingClientRect();
        return { top, gap: Math.round(trigger.getBoundingClientRect().top - bottom) };
      };
      const before = place();
      await keyboard.type("srv37");
      const filtered = place();
      const found = rows().length;
      await keyboard.press("Escape");
      await keyboard.press("Escape");
      topBar.style.height = "500px";
      await mouse.click(trigger);
      const belowTheTopBar = place();
      await keyboard.press("Escape");
      // enough room below, and more of it above
      topBar.remove();
      root.style.marginTop = "80px";
      await wait();
      await mouse.click(trigger);
      const roomBelow = place();
      root.style.marginTop = "";
      return { belowTheTopBar, opensBelow: roomBelow.gap < 0, rows: found, gaps: [before.gap, filtered.gap], fieldStays: before.top === filtered.top };
    },
    async shownTabIsClearOfTheFades() {
      await setUp(many(40), ["terminal", "filesystem"], "expanded");
      const clear: boolean[] = [];
      for (const id of ["srv20", "srv8", "srv39", "srv0", "srv1"]) {
        workspace.store.layout.setPanelActiveTab(workspace.panelOf("terminal"), id);
        await wait();
        clear.push(isClear(id));
      }
      return clear;
    },
    async oneCursor() {
      await setUp(many(12), ["terminal", "filesystem"], "select");
      await mouse.click(element("terminal").querySelector(".gyshell-compact-tab-trigger")!);
      const opened = cursors();
      await mouse.move(rows()[3]);
      const pointed = cursors();
      await keyboard.press("ArrowDown");
      const moved = cursors();
      await mouse.move(rows()[6]);
      await keyboard.press("Enter");
      return { opened, pointed, moved, shown: shown("terminal") };
    },
    async cursorAfterTheWheel() {
      await setUp(many(40), ["terminal", "filesystem"], "select");
      await mouse.click(element("terminal").querySelector(".gyshell-compact-tab-trigger")!);
      const list = menu()!.querySelector<HTMLElement>(".gyshell-compact-tab-list")!;
      const at = mouse.centerOf(rows()[3]);
      const pointed = () => document.elementFromPoint(...at)!.closest<HTMLElement>(".gyshell-compact-tab-option")!.dataset.layoutTabId;
      await mouse.move(at);
      await mouse.wheel(at, 0, 240);
      const byWheel = { scrolled: list.scrollTop > 0, onPointed: cursors().join() === pointed() };
      // by keys it scrolls as well, and the pointer rests on another row
      for (let step = 0; step < 14; step += 1) await keyboard.press("ArrowDown");
      const byKeys = Number(cursors()[0]!.slice(3)) - Number(pointed()!.slice(3)) > 3;
      await mouse.wheel(at, 0, -120);
      return { byWheel, byKeys, byWheelAfterKeys: cursors().join() === pointed() };
    },
    async filterFromEightTabs() {
      const has: boolean[] = [];
      for (const count of [7, 8]) {
        await setUp(many(count), ["terminal", "filesystem"], "select");
        await mouse.click(stack()!);
        has.push(menu()!.querySelector("input") !== null);
        await keyboard.press("Escape");
      }
      return has;
    },
    async scrollbarBesideASplitter() {
      await setUp(many(40), ["listPanel", "terminal"], "expanded");
      const list = element("listPanel").querySelector<HTMLElement>(".list-panel-body")!;
      const isLeft = element("listPanel").getBoundingClientRect().left < element("terminal").getBoundingClientRect().left;
      const width = element("listPanel").offsetWidth;
      const { right, top } = thumb(element("listPanel")).getBoundingClientRect();
      const edge = list.getBoundingClientRect().right;
      const scrolled: boolean[] = [];
      for (const x of [edge - 1.5, edge - 5]) {
        list.scrollTop = 0;
        await mouse.move([x, top + 6]);
        await mouse.dragFrom([x, top + 6], [-20, 60]);
        scrolled.push(list.scrollTop > 60);
      }
      return { isLeft, atTheEdge: right === edge, scrolled, sameWidth: element("listPanel").offsetWidth === width };
    },
    async listScrollbar() {
      await setUp(many(40), ["terminal", "filesystem"], "expanded");
      await mouse.click(stack()!);
      const list = menu()!.querySelector<HTMLElement>(".gyshell-compact-tab-list")!;
      await mouse.drag(thumb(menu()!), [0, 80]);
      const dragged = list.scrollTop;
      await mouse.wheel(thumb(menu()!), 0, 60);
      const wheelOverIt = list.scrollTop > dragged;
      list.scrollTop = 0;
      const { right, bottom } = list.getBoundingClientRect();
      await mouse.clickAt([right - 3, bottom - 4]);
      return { dragged: dragged > 80, wheelOverIt, pageByAPress: list.scrollTop === list.clientHeight, open: menu() !== null, typing: document.activeElement === menu()!.querySelector("input"), takesRoom: list.offsetWidth - list.clientWidth };
    },
  };
};

runWorkspaceCases("panel tab strip", cases, (check) => {
  check("wheel", "a wheel goes through the tabs, to their first and last, and shows no other one", {
    downGoesOn: true,
    upGoesBack: true,
    sidewaysStill: true,
    first: 0,
    isAtLast: true,
    slowly: true,
    shown: "srv0",
  });
  check("tabsBeforeItGo", "the shown tab stays in sight when others are closed or opened, unless the user has scrolled on", {
    stays: true,
    staysClear: true,
    scrolledOn: 0,
  });
  check("wholeTabsUnderTheLine", "the line that shows where the tabs are scrolled to takes no part of them", {
    isUnderTheLine: true,
    top: "srv1",
    shown: "srv1",
  });
  check("dropsOnTheStack", "a tab dropped on the stack becomes the first one in sight, and does not split the panel", {
    hitsStack: [true, true],
    first: "srv2",
    isBeforeTheFirstSeen: true,
    panels: 1,
  });
  check("listRowsInUse", "a row's close button is clear of the scrollbar, and the line where a row lands is over the list", {
    closesAtItsLastPixel: true,
    isIndicatorOnTop: true,
  });
  const isReadable = { titleHasRoom: true, isMarkSeen: true };
  check("foundByAddress", "a tab found by its address shows what was found, and enough of its name", {
    long: [isReadable, isReadable],
    isChineseWhole: true,
    both: [isReadable, isReadable],
    short: "root@10.20.30.41:2222",
  });
  check("filterAfterScrolling", "the tab that Enter takes is in sight, also when the list was scrolled before", { cursor: ["srv0"], isInSight: true });
  const goesOn = { asks: true, open: true, typing: true };
  check("closingSeveralFromTheList", "the list stays while a dialog asks whether to close a tab, and has the keyboard again", [goesOn, goesOn]);
  check("oneWideTab", "one tab alone has no list, also when it is wider than the bar", { isCutOff: true, stack: false });
  const closed = { typing: true, closed: true, keyboardStays: true };
  check("listThatIsNoLongerNeeded", "when the tabs fit again the list closes, and the keyboard stays in the panel", [closed, closed]);
  check("stackThatIsNoLongerNeeded", "the stack hands the keyboard to the shown tab, and its list does not come back with it", {
    onStack: true,
    keyboardOnShown: true,
    listComesBack: false,
  });
  check("chosenTabHasTheKeyboard", "a file or monitor tab that is chosen from the list has the keyboard", [true, true]);
  check("wheelWithRoomForAll", "with room for all tabs the wheel is not taken, and nothing says that there are more", {
    taken: [false],
    stack: false,
    fades: "",
  });
  check("fadesWhereTabsGoOn", "the tabs fade out only at an end where they go on", ["after", "before,after", "before"]);
  check("stackComesOnce", "the stack comes and goes once as the panel is resized, and the header keeps its height", {
    atFirst: false,
    atLast: true,
    cameWith: 1,
    wentWith: 1,
    atTheSameWidths: true,
    height: 28,
  });
  check("anyTabByTheList", "every tab is in the list behind the stack, the shown one also when it is scrolled away", {
    count: "40",
    open: { cursor: ["srv0"], typing: true },
    found: { rows: ["srv37"], status: "1/40", sameWidth: true },
    chosen: { shown: "srv37", closed: true, clear: true },
    away: false,
    cursor: ["srv37"],
    back: true,
  });
  check("listAboveTheHeader", "with no room below it the list stays at the header while it is filtered", {
    belowTheTopBar: { top: 508, gap: 1 },
    opensBelow: true,
    rows: 1,
    gaps: [1, 1],
    fieldStays: true,
  });
  check("shownTabIsClearOfTheFades", "the tab that is shown is not under an end that fades out", [true, true, true, true, true]);
  check("oneCursor", "pointer and keyboard move the same cursor", {
    opened: ["srv0"],
    pointed: ["srv3"],
    moved: ["srv4"],
    shown: "srv6",
  });
  check("cursorAfterTheWheel", "the cursor follows the pointer when the wheel turns, and not when keys scroll the list", {
    byWheel: { scrolled: true, onPointed: true },
    byKeys: true,
    byWheelAfterKeys: true,
  });
  check("filterFromEightTabs", "a list that is read at a glance has no filter", [false, true]);
  check("scrollbarBesideASplitter", "the scrollbar of a panel scrolls, over the margin of the splitter as well", {
    isLeft: true,
    atTheEdge: true,
    scrolled: [true, true],
    sameWidth: true,
  });
  check("listScrollbar", "the list's scrollbar is used as any other, takes no room, and leaves the keyboard alone", {
    dragged: true,
    wheelOverIt: true,
    pageByAPress: true,
    open: true,
    typing: true,
    takesRoom: 0,
  });
});
