import { can } from '@pos/shared';
import { useEffect, useRef, useState } from 'react';
import { Link, Outlet, useLocation } from 'react-router';
import { capitalize } from './accounting-setup.tsx';
import { LanguageSwitch } from './form.tsx';
import { Icon, Logo, type IconName } from './icons.tsx';
import { rich, t, term } from './language.ts';
import { GROUPS, placeOf } from './navigation.ts';
import { useSession } from './session.tsx';

/** Which groups of the menu are open. Kept on this device. */
const PLACE = 'menu-open';
function readOpen(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(PLACE) ?? 'null');
    if (Array.isArray(saved)) return saved.filter((id) => typeof id === 'string');
  } catch {
    // Someone else wrote it. Start again.
  }
  return ['selling'];
}

function Menu({ onGo }: { onGo: () => void }) {
  const { tenant, platformAdmin } = useSession();
  const { pathname } = useLocation();
  const [open, setOpen] = useState(readOpen);
  const here = placeOf(pathname).group?.id;
  // The group of this page is opened once, and can be closed again.
  const [seen, setSeen] = useState<string>();
  if (here !== seen) {
    setSeen(here);
    if (here && !open.includes(here)) setOpen([...open, here]);
  }
  const menu = useRef<HTMLElement>(null);
  // The menu can be longer than the screen. Shows the part with this page.
  useEffect(() => {
    const link = menu.current?.querySelector<HTMLElement>('[aria-current]');
    if (!link || !menu.current || link.offsetTop < menu.current.clientHeight - link.offsetHeight) return;
    menu.current.scrollTop = link.offsetTop - menu.current.clientHeight / 2;
  }, []);
  const toggle = (id: string) => {
    const next = open.includes(id) ? open.filter((other) => other !== id) : [...open, id];
    localStorage.setItem(PLACE, JSON.stringify(next));
    setOpen(next);
  };
  const top = (path: string, name: string, icon: IconName, current = pathname === path) => (
    <li><Link to={path} aria-current={current ? 'page' : undefined} onClick={onGo}><Icon name={icon} />{name}</Link></li>
  );
  return (
    <nav ref={menu} aria-label={t`Menu`}>
      <ul>
        {top('/', t`Overview`, 'overview')}
        {can(tenant.role, 'sell') && top('/sell', t`Sell`, 'sell')}
        {GROUPS.map(({ id, name, icon, places }) => {
          const allowed = places.filter(({ needs }) => !needs || can(tenant.role, needs));
          return allowed.length > 0 && (
            <li key={id}>
              <button type="button" aria-expanded={open.includes(id)} onClick={() => { toggle(id); }}>
                <Icon name={icon} />{name}<Icon name="down" />
              </button>
              <ul hidden={!open.includes(id)}>
                {allowed.map((place) => (
                  <li key={place.path}>
                    <Link
                      to={place.path}
                      aria-current={pathname === place.path || pathname.startsWith(`${place.path}/`) ? 'page' : undefined}
                      onClick={onGo}
                    >
                      {place.name}
                    </Link>
                  </li>
                ))}
              </ul>
            </li>
          );
        })}
        {can(tenant.role, 'view_reports') &&
          top('/reports/profit-and-loss', t`Reports`, 'reports', pathname.startsWith('/reports/'))}
        {platformAdmin && top('/platform', t`Platform`, 'platform')}
      </ul>
    </nav>
  );
}

/** Where this page is, with a way back up. */
function Trail() {
  const { pathname } = useLocation();
  const { group, place } = placeOf(pathname);
  const alone = { '/': t`Overview`, '/sell': t`Sell` }[pathname] ?? (pathname.startsWith('/reports/') ? t`Reports` : null);
  if (!place) return alone && <span className="here">{alone}</span>;
  return (
    <nav aria-label={t`You are here`}>
      <ol>
        {group?.name !== place.name && <li>{group?.name}<Icon name="next" /></li>}
        <li>
          {pathname === place.path
            ? <span aria-current="page">{place.name}</span>
            : <Link to={place.path}>{place.name}</Link>}
        </li>
      </ol>
    </nav>
  );
}

/** What is around every screen of a company: the menu, and a bar that says where you are. */
export function Layout() {
  const { email, tenant, signOut } = useSession();
  const [failed, setFailed] = useState(false);
  // Only on a small screen. On a large one the menu is always there.
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const closer = useRef<HTMLButtonElement>(null);
  useEffect(() => { document.title = tenant.name; }, [tenant.name]);
  useEffect(() => {
    if (!open) return;
    closer.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      opener.current?.focus();
    };
    addEventListener('keydown', onKey);
    return () => { removeEventListener('keydown', onKey); };
  }, [open]);
  const close = () => { setOpen(false); };
  return (
    <div className="app">
      <a className="skip" href="#screen">{t`Skip to the page`}</a>
      <aside className={open ? 'side open' : 'side'} id="menu">
        <Link to="/" className="brand" onClick={close}><Logo />{tenant.name}</Link>
        <Menu onGo={close} />
        <div className="account">
          <span>{email}<small>{capitalize(term(tenant.role))}</small></span>
          <LanguageSwitch />
          <button type="button" onClick={() => { signOut().catch(() => { setFailed(true); }); }}>
            {t`Sign out`}
          </button>
        </div>
        {open && (
          <button
            ref={closer}
            type="button"
            className="close"
            aria-label={t`Close the menu`}
            onClick={() => { close(); opener.current?.focus(); }}
          >
            <Icon name="close" />
          </button>
        )}
      </aside>
      {open && <button type="button" className="shade" tabIndex={-1} aria-hidden="true" onClick={close} />}
      <div className="page" inert={open}>
        <div className="bar">
          <button
            ref={opener}
            type="button"
            aria-label={t`Open the menu`}
            aria-expanded={open}
            aria-controls="menu"
            onClick={() => { setOpen(true); }}
          >
            <Icon name="menu" />
          </button>
          <Trail />
        </div>
        {failed && <p role="alert" className="notice">{t`Could not sign out. Try again.`}</p>}
        {tenant.suspended && (
          <p className="notice">
            {t`This company is suspended. You can look at everything, but nothing can be changed.`}
            {can(tenant.role, 'administer') && (
              <> {rich`${<Link to="/company-settings">{t`Download all data`}</Link>} to keep it.`}</>
            )}
          </p>
        )}
        <main id="screen" tabIndex={-1}>
          <Outlet />
        </main>
      </div>
    </div>
  );
}
