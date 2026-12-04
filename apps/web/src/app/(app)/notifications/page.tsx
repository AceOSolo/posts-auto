import { frenchDateTime } from '@posts-auto/core';
import { type InAppNotification, getNotificationPreferences, listNotifications, markAllNotificationsRead, setEmailPreferences } from '@posts-auto/services';
import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Flash } from '../../../components/flash.tsx';
import { PageHeader } from '../../../components/page-header.tsx';
import { PushDevice } from '../../../components/push-device.tsx';
import { database } from '../../../server/context.ts';
import { requireUserId } from '../../../server/session.ts';
import styles from './notifications.module.css';
import { subscribePushAction, unsubscribePushAction } from './push-actions.ts';

export const metadata: Metadata = { title: 'Notifications' };
export const dynamic = 'force-dynamic';

const TIME_ZONE = 'Europe/Paris';
const dayKey = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
const timeOfDay = frenchDateTime({ timeZone: TIME_ZONE, hour: '2-digit', minute: '2-digit' });
const shortDay = frenchDateTime({ timeZone: TIME_ZONE, day: 'numeric', month: 'short' });
const shortDayWithYear = frenchDateTime({ timeZone: TIME_ZONE, day: 'numeric', month: 'short', year: 'numeric' });

/** « aujourd’hui à 9 h 30 », « hier à 17 h », « 28 nov. à 12 h » : le jour vu de Paris. */
function when(at: Date, now: Date): string {
  const day = dayKey.format(at);
  const time = timeOfDay.format(at);
  if (day === dayKey.format(now)) return `aujourd’hui à ${time}`;
  if (day === dayKey.format(new Date(now.getTime() - 86_400_000))) return `hier à ${time}`;
  const sameYear = day.slice(0, 4) === dayKey.format(now).slice(0, 4);
  return `${(sameYear ? shortDay : shortDayWithYear).format(at)} à ${time}`;
}

async function markAllRead(): Promise<void> {
  'use server';
  const userId = await requireUserId();
  await markAllNotificationsRead(database(), userId, new Date());
  redirect('/notifications');
}

async function savePreferences(formData: FormData): Promise<void> {
  'use server';
  const userId = await requireUserId();
  await setEmailPreferences(database(), userId, formData.getAll('email').map(String));
  redirect('/notifications?message=preferences-enregistrees');
}

function NotificationList({ items, now }: { items: readonly InAppNotification[]; now: Date }) {
  return (
    <ul className={styles.list}>
      {items.map((item) => {
        const content = (
          <>
            <span className={styles.dot} aria-hidden="true" />
            <span className={styles.title}>{item.title}</span>
            <time dateTime={item.createdAt.toISOString()}>{when(item.createdAt, now)}</time>
          </>
        );
        return (
          <li key={item.id} className={item.read ? styles.read : styles.unread}>
            {item.href ? (
              <Link href={item.href} className={styles.item}>
                {content}
              </Link>
            ) : (
              <div className={styles.item}>{content}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** Notifications dans l'application et réglage des e-mails (NOT-01). */
export default async function NotificationsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const userId = await requireUserId();
  const { message } = await searchParams;
  const now = new Date();
  const [{ items, unread }, preferences] = await Promise.all([listNotifications(database(), userId), getNotificationPreferences(database(), userId)]);
  const fresh = items.filter((item) => !item.read);
  const seen = items.filter((item) => item.read);
  const enabled = preferences.filter((preference) => preference.email).length;
  const pushKey = process.env['VAPID_PUBLIC_KEY']?.trim() ?? '';
  const emailSummary =
    enabled === preferences.length
      ? 'Vous recevez tous les e-mails : rappels avant les créneaux, erreurs de publication, connexions LinkedIn qui expirent.'
      : enabled === 0
        ? 'Vous ne recevez aucun e-mail. Tout reste visible ici.'
        : `Vous recevez ${enabled} types d’e-mail sur ${preferences.length}. Les autres restent visibles ici.`;

  return (
    <>
      <PageHeader
        title="Notifications"
        action={
          unread > 0 ? (
            <form action={markAllRead}>
              <button type="submit">Tout marquer comme lu</button>
            </form>
          ) : undefined
        }
      />
      <Flash code={message} />

      {items.length === 0 ? (
        <div className={`${styles.list} ${styles.empty}`}>
          <p>Rien de nouveau.</p>
          <p>Un post à valider, une publication en erreur ou une connexion LinkedIn qui expire : vous le verrez ici.</p>
        </div>
      ) : (
        <>
          {fresh.length > 0 && (
            <section aria-labelledby="nouvelles">
              <h2 id="nouvelles">
                Nouvelles <span className="count">{fresh.length}</span>
              </h2>
              <NotificationList items={fresh} now={now} />
            </section>
          )}
          {seen.length > 0 && (
            <section aria-labelledby="lues">
              <h2 id="lues">Déjà lues</h2>
              <NotificationList items={seen} now={now} />
            </section>
          )}
        </>
      )}

      {/* M6 (NOT-02) : sans clés VAPID configurées, la section n'apparaît pas. */}
      {pushKey !== '' && (
        <section aria-labelledby="appareil">
          <h2 id="appareil">Sur cet appareil</h2>
          <div className={styles.list}>
            <div className={styles.row}>
              <div className={styles.text}>
                <PushDevice publicKey={pushKey} subscribe={subscribePushAction} unsubscribe={unsubscribePushAction} />
              </div>
            </div>
          </div>
        </section>
      )}

      <section aria-labelledby="emails">
        <h2 id="emails">E-mails</h2>
        <div className={styles.list}>
          <div className={styles.row}>
            <div className={styles.text}>
              <p>{emailSummary}</p>
            </div>
            <details id="reglages" className={styles.settings} open={message === 'preferences-enregistrees'}>
              <summary>Choisir mes e-mails</summary>
              <form action={savePreferences} className="stack">
                {preferences.map((preference) => (
                  <label key={preference.kind} className="check">
                    <input type="checkbox" name="email" value={preference.kind} defaultChecked={preference.email} /> {preference.label}
                  </label>
                ))}
                <button type="submit">Enregistrer</button>
              </form>
            </details>
          </div>
        </div>
      </section>
    </>
  );
}
