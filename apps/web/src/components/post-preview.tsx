/**
 * Aperçu fidèle du rendu LinkedIn (VAL-01) : texte coupé à « … voir plus » comme sur
 * l'application mobile, marqueurs [À COMPLÉTER] surlignés (VAL-03), photos dans l'ordre.
 * Fonctionne sans JavaScript (<details>).
 */
import { findBlockingMarkers } from '@posts-auto/core';
import type { PostMedia, PostPoll } from '@posts-auto/services';
import type { ReactNode } from 'react';
import { AccountAvatar } from './account-avatar.tsx';

const POLL_DURATION_LABELS: Record<PostPoll['duration'], string> = { ONE_DAY: '1 jour', THREE_DAYS: '3 jours', SEVEN_DAYS: '1 semaine', FOURTEEN_DAYS: '2 semaines' };

/** Longueur affichée avant « voir plus » sur mobile (environ trois lignes). */
const FOLD = 210;

function withMarkers(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  for (const marker of findBlockingMarkers(text)) {
    if (marker.start > last) nodes.push(text.slice(last, marker.start));
    nodes.push(
      <mark key={`${keyPrefix}-${marker.start}`} className="marker" title="À compléter avant de valider">
        {marker.text}
      </mark>,
    );
    last = marker.end;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

/** Coupe sans tomber au milieu d'un mot ni d'un marqueur. */
function foldAt(text: string): number {
  if (text.length <= FOLD + 40) return text.length;
  let cut = text.lastIndexOf(' ', FOLD);
  if (cut < FOLD / 2) cut = FOLD;
  for (const marker of findBlockingMarkers(text)) {
    if (marker.start < cut && marker.end > cut) cut = marker.start;
  }
  return cut;
}

export function PostPreview({
  accountName,
  accountKind,
  avatarUrl = null,
  body: rawBody,
  media,
  firstComment = null,
  poll = null,
  mediaBase = '/media',
  expanded = false,
}: {
  accountName: string;
  accountKind: 'profile' | 'page';
  /** Photo reprise de LinkedIn ; sans elle, les initiales. */
  avatarUrl?: string | null;
  body: string;
  media: readonly PostMedia[];
  /** PUB-07 : publié sous le post, il se relit avec lui avant de valider. */
  firstComment?: string | null;
  /** M4 : sondage, affiché sous le texte à la place des images. */
  poll?: PostPoll | null;
  /** Adresse des images : `/media` avec une session, le lien de validation sinon (VAL-06). */
  mediaBase?: string;
  expanded?: boolean;
}) {
  // PUB-08 : une mention s'affiche comme sur LinkedIn, « @Nom de la page ».
  const body = rawBody.replace(/@\[([^\]\n]{1,100})\]\(urn:li:(?:organization|person):[A-Za-z0-9_-]{1,40}\)/g, '@$1');
  const cut = expanded ? body.length : foldAt(body);

  return (
    <article className="li-preview" aria-label={`Aperçu LinkedIn du post de ${accountName}`}>
      <header className="li-author">
        <AccountAvatar name={accountName} src={avatarUrl} size={48} className={`li-avatar ${accountKind}`} />
        <span className="li-who">
          <strong>{accountName}</strong>
        </span>
        <span className="li-dots" aria-hidden="true">
          •••
        </span>
      </header>
      <div className="li-text">
        {withMarkers(body.slice(0, cut), 'a')}
        {cut < body.length && (
          <details className="li-more">
            <summary>… voir plus</summary>
            {withMarkers(body.slice(cut), 'b')}
          </details>
        )}
      </div>
      {media.length > 0 && (
        <div className={`li-media count-${Math.min(media.length, 5)}`}>
          {media.slice(0, 5).map((item, index) => (
            <figure key={item.assetId} className={index === 0 ? 'cover' : undefined}>
              {item.isVideo ? (
                // M4 : vidéo du client, lue sur place (sans lecture automatique).
                <video src={`${mediaBase}/${item.assetId}`} controls preload="metadata" aria-label={item.altText ?? 'Vidéo du post'} />
              ) : item.isDocument ? (
                // VIS-10 : carrousel PDF, ouvert dans un nouvel onglet.
                <a href={`${mediaBase}/${item.assetId}`} target="_blank" rel="noopener noreferrer" className="document-link">
                  Carrousel PDF : {item.altText ?? 'document'}
                </a>
              ) : (
                <>
                  {/* eslint-disable-next-line @next/next/no-img-element -- images privées servies par /media */}
                  <img src={`${mediaBase}/${item.assetId}`} alt={item.altText ?? `Photo ${index + 1}`} loading="lazy" />
                </>
              )}
              {index === 4 && media.length > 5 && <span className="more">+{media.length - 5}</span>}
              {item.aiGenerated && <span className="ai-badge">Image générée par IA</span>}
            </figure>
          ))}
        </div>
      )}
      {poll !== null && (
        <fieldset className="li-poll" disabled>
          <legend>{poll.question}</legend>
          {poll.options.map((option) => (
            <span key={option} className="li-poll-option">
              {option}
            </span>
          ))}
          <small>Sondage · {POLL_DURATION_LABELS[poll.duration]}</small>
        </fieldset>
      )}
      {firstComment !== null && firstComment !== '' && (
        <aside className="li-comment" aria-label="Premier commentaire">
          <strong>Premier commentaire, publié sous le post</strong>
          <p>{withMarkers(firstComment, 'c')}</p>
        </aside>
      )}
    </article>
  );
}
