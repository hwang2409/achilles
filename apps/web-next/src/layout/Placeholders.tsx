import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { focusFirstVisible } from "./focus";
import { Button } from "./Button";
import { Icon } from "./Icon";
import { chats, newChat, newPage, pages, type Destination } from "./destinations";
import { RouteLink, type OpenDestination } from "./RouteLink";

export function EmptyState({ open, showPalette }: { open: OpenDestination; showPalette: (event: { currentTarget: Element }) => void }) {
  return <section className="empty"><div className="box">
    <h1>No chat open</h1>
    <RouteLink className="empty-action" item={newChat} open={open}>New chat</RouteLink>
    <RouteLink className="empty-action" item={newPage} open={open}>New page</RouteLink>
    <Button className="empty-action" onClick={showPalette}>Go to chat, page, or command<kbd>⌘K</kbd></Button>
    <h2>Waiting on you <span>2</span></h2>
    <RouteLink className="empty-item" item={chats[0]} open={open}><span className="attention">approval</span><span><code>git push origin fix/eval-wait</code><small>{chats[0].title}</small></span></RouteLink>
    <RouteLink className="empty-item" item={chats[1]} open={open}><span>question</span><span>Keep the old /budget route as a redirect?<small>{chats[1].title}</small></span></RouteLink>
  </div></section>;
}

export function ViewHeader({ title, context, detail, children }: { title?: string; context?: string; detail?: string; children?: ReactNode }) {
  return <header className="vh">
    <div className="history">
      <Button className="ib" aria-label="Go back" onClick={() => history.back()}><Icon small name="left" /></Button>
      <Button className="ib" aria-label="Go forward" onClick={() => history.forward()}><Icon small name="right" /></Button>
    </div>
    {title && <h1>{context && <span>{context} / </span>}{title}</h1>}
    {(detail || children) && <div className="view-detail">{detail && <span>{detail}</span>}{children}</div>}
  </header>;
}

function Composer({ page = false }: { page?: boolean }) {
  return <div className="comp-wrap"><div className="comp" aria-label="Composer preview">
    <textarea aria-label={page ? "Change this page" : "Message zeta"} placeholder={page ? "Change this page" : "Message zeta"} disabled />
    <div className="comp-meta"><span>opus 4.5</span><span className="grow" />
      <Button className="ib" disabled aria-label="Attach file"><Icon small name="clip" /></Button>
      <Button className="ib" disabled aria-label="Send message"><Icon small name="up" /></Button>
    </div>
  </div></div>;
}

const steps = [
  ["read", "tests/test_eval_stack.py", "0.1s"],
  ["bash", "gh run view 1849 --log-failed | tail -40", "2.3s"],
  ["bash", "uv run pytest tests/test_eval_stack.py -x", "exit 1"],
];

// rendered twice (chat header on desktop, mobile bar on narrow); CSS shows exactly one, so ids differ.
export function ChatMenu({ id, item, close }: { id: string; item: Destination; close: OpenDestination }) {
  return <>
    <Button className="ib" popoverTarget={id} aria-label="More chat actions" title="More chat actions"><Icon small name="more" /></Button>
    <div className="menu" id={id} popover="auto" aria-label="Chat actions">
      <Button className="row" onClick={() => {
        void navigator.clipboard?.writeText(location.href);
        document.getElementById(id)?.hidePopover();
      }}>Copy link</Button>
      <Button className="row" onClick={() => {
        document.getElementById(id)?.hidePopover();
        flushSync(() => close(item));
        focusFirstVisible([...document.querySelectorAll('.tabs [aria-current="page"], .tabs .add, .mobile-bar [aria-controls="workspace-sidebar"]')]);
      }}>Close tab</Button>
    </div>
  </>;
}

export function Chat({ item, close }: { item: Destination; close: OpenDestination }) {
  const example = item === chats[0];
  return <>
    <ViewHeader title={item.title} context="fulcrum" detail={example ? "1 agent" : undefined}>
      <ChatMenu id="chat-menu" item={item} close={close} />
    </ViewHeader>
    <div className="scroll transcript"><article className="doc" aria-label={item.title}>
      {example ? <>
        <p className="you">the eval-stack test failed twice on main this morning, passes locally. find out why and fix it.</p>
        <p className="chat-intro">Reading the test and the failed CI logs, then running it the way CI does.</p>
        <ul className="steps mono" aria-label="Tool steps">
          {steps.map(([tool, command, result]) => <li className="step" key={command}><span>{tool}</span><span title={command}>{command}</span><span>{result}</span></li>)}
          <li>4 more steps</li>
        </ul>
        <p>The test sleeps a fixed <code>2s</code> for the stack to answer. On CI a cold start builds the web assets first and takes 3–5s. I replaced the sleep with a health poll.</p>
        <figure className="diff"><figcaption><span>tests/test_eval_stack.py</span><span>+4 −1</span></figcaption>
          <pre><code><span className="del">-   time.sleep(2)</span>{"\n"}<span className="added">+   deadline = time.monotonic() + 30{"\n"}+   while not stack.healthy():{"\n"}+       assert time.monotonic() &lt; deadline{"\n"}+       time.sleep(0.2)</span></code></pre>
        </figure>
        <p className="agent"><strong>reviewer</strong> checking a cold cache <span>1m 12s</span></p>
        <section className="appr" aria-label="Example approval">
          <header><span className="attention">approval needed</span><span>worker · bash</span></header>
          <div className="approval-command"><code>git push origin fix/eval-wait</code></div>
          <p>Passes from a cold cache in 4.1s. Pushes one commit to a new branch so CI can run it.</p>
          <div className="approval-actions"><Button className="btn primary" disabled>allow once</Button><Button className="btn" disabled>allow for this chat</Button><Button className="btn" disabled>deny</Button></div>
        </section>
      </> : <p className="placeholder">No messages in this preview.</p>}
    </article></div>
    <Composer />
  </>;
}

const books = [
  ["Notes on Quiet Interfaces", "A. Sample", 72, "Nov 12"],
  ["Small Modules, Deep Seams", "B. Sample", 40, "Nov 20"],
  ["Feedback Loops in Practice", "C. Sample", 15, "Nov 26"],
  ["A Field Guide to Margins", "D. Sample", 5, "Nov 30"],
] as const;

export function Page({ item }: { item: Destination }) {
  const example = item === pages[0];
  return <div className="split">
    <section className="pane" aria-label="Page preview">
      <ViewHeader title={item.title} context="personal" detail={example ? "revision 14" : undefined} />
      <div className="pg"><h2>{item.title}</h2>
        {example ? <>
          <p>Books to read, in progress, and finished.</p>
          <dl className="page-counts">{[["books", 37], ["in progress", 4], ["finished this year", 11], ["to read", 22]].map(([label, count]) => <div key={label}><dt>{label}</dt><dd>{count}</dd></div>)}</dl>
          <table><caption>In progress</caption><thead><tr><th>title</th><th>author</th><th>progress</th><th>started</th></tr></thead><tbody>
            {books.map(([title, author, value, date]) => <tr key={title}><td>{title}</td><td>{author}</td><td><progress value={value} max={100} aria-label={`${title} progress`} /> {value}%</td><td>{date}</td></tr>)}
          </tbody></table>
        </> : <p>No page content in this preview.</p>}
      </div>
    </section>
    <aside className="pchat" aria-label="Page chat">
      <h2>page chat</h2>
      <div className="scroll"><div className="doc">
        {example ? <><p className="you">add a count of books finished this year next to the totals</p>
          <p>The finished date is already in the books table. I’ll count books finished this year and add the total.</p>
          <ul className="steps mono" aria-label="Page tool steps"><li className="step"><span>read</span><span>page/App.tsx</span><span>0.1s</span></li><li className="step"><span>query</span><span>books finished in 2026</span><span>0.2s</span></li><li className="step"><span>edit</span><span>page/App.tsx</span><span>+9 −2</span></li></ul>
          <p className="agent">revision 14 <span>built 9:02</span></p>
          <p className="you">also sort in progress by percent, highest first</p><p>Sorting the in progress list by progress, descending.</p>
          <p className="agent">revision 15 <span>building</span></p></> : <p>No messages in this preview.</p>}
      </div></div>
      <Composer page />
    </aside>
  </div>;
}
