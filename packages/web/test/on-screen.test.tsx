// v0.8.5: every view says itself what it shows, and one place answers for the
// notifier, the read marks and the unread counts (workbench/on-screen.ts).
import { act, render } from '@testing-library/react';
import { StrictMode, useState, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ConversationPage } from '../src/components/ConversationPage.js';
import { MainPage } from '../src/components/shell/MainPage.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { TabInFrontContext } from '../src/workbench/dirty-tabs.js';
import { ShowsSession, onScreen, subscribeOnScreen, useOnScreen } from '../src/workbench/on-screen.js';

function Shows({ channelId, root = null }: { channelId: string; root?: string | null }) {
  useOnScreen({ kind: 'conversation', channelId, threadRootId: root });
  return null;
}
const shown = () => onScreen().surfaces.map(item => (item.kind === 'session' ? item.sessionId : [item.channelId, item.threadRootId].filter(Boolean).join('/')));

describe('what is on the screen', () => {
  it('what the views say, once each, and nothing of those behind another page', () => {
    const view = render(
      <StrictMode>
        <Shows channelId="build" /><Shows channelId="build" root="r1" /><ShowsSession sessionId="s1" /><ShowsSession sessionId="s1" />
        <TabInFrontContext.Provider value={false}><ShowsSession sessionId="behind" /><Shows channelId="ops" /></TabInFrontContext.Provider>
      </StrictMode>,
    );
    expect(shown().sort()).toEqual(['build', 'build/r1', 's1']);
    expect([...onScreen().conversations]).toEqual(['build']);
    expect([...onScreen().sessions]).toEqual(['s1']);
    view.unmount();
    expect(onScreen().surfaces).toEqual([]);
  });

  it('a thread alone is not its conversation', () => {
    render(<Shows channelId="build" root="r1" />);
    expect(shown()).toEqual(['build/r1']);
    expect(onScreen().conversations.size).toBe(0);
  });

  it('tells only of a change, and keeps the parts that did not change', () => {
    const heard = vi.fn();
    const stop = subscribeOnScreen(heard);
    let set!: (ids: string[]) => void;
    function Views() {
      const [ids, setIds] = useState(['a']);
      set = setIds;
      return <>{ids.map((id, at) => <ShowsSession key={at} sessionId={id} />)}</>;
    }
    render(<Views />);
    heard.mockClear();
    const { conversations, sessions } = onScreen();
    act(() => set(['a', 'a']));
    expect(heard).not.toHaveBeenCalled();
    expect(onScreen().sessions).toBe(sessions);
    act(() => set(['b']));
    expect(heard).toHaveBeenCalled();
    expect([...onScreen().sessions]).toEqual(['b']);
    expect(onScreen().conversations).toBe(conversations);
    stop();
  });

  it('a page of the main pane under something else shows nothing, also when it is the one of the rail', () => {
    const page = (front: boolean): ReactNode => (
      <LocaleProvider>
        <TabInFrontContext.Provider value={front}>
          <MainPage kind="agents" place="agents" slots={{ actions: null, head: null, list: null }} onScreen toasts={false}><ShowsSession sessionId="s1" /></MainPage>
        </TabInFrontContext.Provider>
      </LocaleProvider>
    );
    const view = render(page(false));
    expect(shown()).toEqual([]);
    view.rerender(page(true));
    expect(shown()).toEqual(['s1']);
  });

  it('a session or a bot on its page: not under the side pane that covers it, and what that shows is', () => {
    let width = 600;
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) { return this.classList.contains('right-pane-host') ? width : 0; });
    const resize = (to: number) => act(() => { width = to; window.dispatchEvent(new Event('resize')); });
    const page = (open: boolean) => (
      <LocaleProvider>
        <ConversationPage pane={open ? { widthId: 'x', title: 'Worker', onClose: () => undefined, children: <ShowsSession sessionId="worker" /> } : null}>
          <ShowsSession sessionId="bot" />
        </ConversationPage>
      </LocaleProvider>
    );
    const view = render(page(false));
    expect(shown()).toEqual(['bot']);
    view.rerender(page(true));
    expect(shown()).toEqual(['worker']);
    resize(1000);
    expect(shown().sort()).toEqual(['bot', 'worker']);
    resize(400);
    expect(shown()).toEqual(['worker']);
    view.rerender(page(false));
    expect(shown()).toEqual(['bot']);
  });
});
