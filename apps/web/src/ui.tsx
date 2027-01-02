import type { DocumentStatus } from '@pos/shared';
import type { ReactNode } from 'react';
import { text } from './accounting-setup.tsx';
import { Icon, Logo } from './icons.tsx';
import { t, term } from './language.ts';

// What the screens are made of, so that the same thing looks the same everywhere.

export type Tone = 'quiet' | 'good' | 'warn' | 'bad';

/** How something stands. The shape says it too: a ring is waiting, a dot is done, a dash is undone. */
export const Status = ({ tone = 'quiet', children }: { tone?: Tone; children: ReactNode }) => (
  // The comma is only read aloud, because the text before it belongs to another column.
  <span className={`status ${tone}`}><span className="unseen">, </span><span>{children}</span></span>
);

const TONES: Record<DocumentStatus, Tone> = { draft: 'warn', posted: 'good', reversed: 'quiet' };
/** Where a document is on its way from draft to the books. */
export const DocumentState = ({ status }: { status: DocumentStatus }) => (
  <Status tone={TONES[status]}>{term(status)}</Status>
);

/** The name of a screen, with the screens that belong to it. */
export const PageHead = ({ title, children }: { title: string; children?: ReactNode }) => (
  <div className="head">
    <h1>{title}</h1>
    {children && <div className="related">{children}</div>}
  </div>
);

/** Says that there is nothing here, and what to do about it. */
export const Empty = ({ children }: { children: ReactNode }) => (
  <div className="empty"><Logo /><p>{children}</p></div>
);

/** Looks something up in a list. Next to it is room for other choices. */
export const Find = (props: { label: string; onFind: (wanted: string) => void; children?: ReactNode }) => (
  <form
    className="row"
    role="search"
    onSubmit={(event) => {
      event.preventDefault();
      props.onFind(text(new FormData(event.currentTarget), 'q').trim());
    }}
  >
    <label>
      {props.label}
      <span className="with-icon"><Icon name="search" /><input name="q" type="search" /></span>
    </label>
    <button>{t`Find`}</button>
    {props.children}
  </form>
);

/** Shows the next part of a list. */
export const More = ({ show, busy, onMore }: { show: boolean | undefined; busy: boolean; onMore: () => void }) =>
  show && <button type="button" className="more" disabled={busy} onClick={onMore}>{t`Show more`}</button>;
