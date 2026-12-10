import { approvalLinkBrand, confirmApprovalLink, previewApprovalLink } from '@posts-auto/services';
import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { BrandMark, brandClassName, brandStyle } from '../../../components/brand-mark.tsx';
import { InstallInvite } from '../../../components/install-invite.tsx';
import { PostPreview } from '../../../components/post-preview.tsx';
import { SubmitOnce } from '../../../components/submit-once.tsx';
import { database } from '../../../server/context.ts';
import '../../marque.css';

/** M12 / ROL-03 : pour un contact de client d'agence, l'onglet porte le nom de l'agence. */
export async function generateMetadata({ params }: { params: Promise<{ token: string }> }): Promise<Metadata> {
  const { token } = await params;
  const brand = TOKEN.test(token) ? await approvalLinkBrand(database(), token, new Date()) : null;
  return { title: brand === null ? 'Valider un post' : { absolute: `Valider un post · ${brand.name}` } };
}
export const dynamic = 'force-dynamic';

const TOKEN = /^[A-Za-z0-9_-]{20,100}$/;

const RESULTS: Record<string, string> = {
  valide: 'Post validé. Il partira à son créneau.',
  'valide-maintenant': 'Post validé : il part dans les minutes qui viennent.',
  lien_invalide: 'Ce lien n’est plus valable : il a déjà servi ou a expiré.',
  deja_traite: 'Ce post a déjà été traité : rien n’a été modifié.',
  a_completer: 'Ce post contient un passage à compléter : ouvrez-le pour le terminer avant de valider.',
  plus_autorise: 'Vous ne pouvez plus valider ce post (droits modifiés entre-temps).',
  refuse: 'La validation n’a pas pu être enregistrée. Ouvrez le post pour en savoir plus.',
  contenu_change: 'Ce post a changé depuis votre lecture : voici la nouvelle version. Relisez-la, puis confirmez.',
  visuel_a_revoir: 'L’image de ce post est à revoir : gardez-la ou refaites-la dans l’application.',
};

async function confirm(token: string, shownStamp: string, keepVisual: boolean): Promise<void> {
  'use server';
  if (!TOKEN.test(token)) redirect('/valider/resultat?r=lien_invalide');
  const outcome = await confirmApprovalLink(database(), token, new Date(), shownStamp, { keepVisual });
  // Contenu modifié ou image à revoir : rien n'est validé, la page remontre la version à jour.
  if (!outcome.ok && (outcome.reason === 'contenu_change' || outcome.reason === 'visuel_a_revoir')) redirect(`/valider/${token}?r=${outcome.reason}`);
  redirect(`/valider/resultat?r=${outcome.ok ? (outcome.departsNow ? 'valide-maintenant' : 'valide') : outcome.reason}`);
}

/**
 * VAL-06 : page ouverte depuis l'e-mail, sans connexion. Elle montre le post et ne valide
 * qu'au clic sur « Confirmer » : un antivirus qui ouvre le lien ne valide rien (REC-14).
 */
export default async function ApprovalPage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { token } = await params;
  const { r } = await searchParams;
  if (token === 'resultat') {
    const text = typeof r === 'string' ? RESULTS[r] : undefined;
    return (
      <main className="narrow">
        <h1>Validation</h1>
        <p className={`flash ${r === 'valide' || r === 'valide-maintenant' ? 'success' : 'error'}`} role="status">
          {text ?? RESULTS['lien_invalide']}
        </p>
        {(r === 'valide' || r === 'valide-maintenant') && <InstallInvite />}
        <p>
          <Link href="/connexion">Ouvrir mes posts</Link>
        </p>
      </main>
    );
  }

  const preview = TOKEN.test(token) ? await previewApprovalLink(database(), token, new Date()) : null;
  if (preview === null) {
    return (
      <main className="narrow">
        <h1>Lien expiré</h1>
        <p>{RESULTS['lien_invalide']}</p>
        <p>
          <Link href="/connexion">Ouvrir mes posts</Link>
        </p>
      </main>
    );
  }

  const brand = await approvalLinkBrand(database(), token, new Date());
  return (
    <main className={brandClassName(brand) || undefined} style={brandStyle(brand)}>
      {brand !== null && (
        <p className="marque-entete">
          <BrandMark brand={brand} />
        </p>
      )}
      <h1>Valider ce post ?</h1>
      {(r === 'contenu_change' || r === 'visuel_a_revoir') && (
        <p className="flash error" role="alert">
          {RESULTS[r]}
        </p>
      )}
      <p className="departure">{preview.departure}</p>
      <PostPreview
        accountName={preview.accountName}
        accountKind={preview.accountKind}
        avatarUrl={preview.accountAvatarUrl}
        body={preview.body}
        media={preview.media}
        firstComment={preview.firstComment}
        poll={preview.poll}
        mediaBase={`/valider/${token}/media`}
        expanded
      />
      <p className="ai-note">Texte préparé avec l’aide de l’IA : vérifiez les faits, chiffres et noms avant de valider.</p>
      {!preview.pending ? (
        <p className="flash error">{RESULTS['deja_traite']}</p>
      ) : preview.hasBlockingMarkers ? (
        <p className="flash error">{RESULTS['a_completer']}</p>
      ) : preview.visualPreparing || preview.visualHeld || preview.visualFailed || preview.visualReview !== null ? (
        <div className="flash error" role="alert">
          <p>
            <strong>
              {preview.visualPreparing
                ? 'Un nouveau visuel est en préparation.'
                : preview.visualHeld
                  ? 'La préparation du nouveau visuel est suspendue.'
                  : preview.visualFailed
                    ? 'Le nouveau visuel n’a pas pu être préparé.'
                    : preview.visualReview?.textChanged
                      ? 'L’image reprend encore l’ancien texte.'
                      : 'L’image a un défaut à vérifier.'}
            </strong>
          </p>
          {preview.visualHeld && <p>Le service qui prépare les visuels n’est pas disponible pour l’instant. Vous pouvez garder l’image actuelle, ou revenir plus tard.</p>}
          {!preview.visualPreparing && !preview.visualHeld && !preview.visualFailed && (preview.visualReview?.issues.length ?? 0) > 0 && (
            <ul>
              {preview.visualReview?.issues.map((issue) => (
                <li key={issue}>{issue}</li>
              ))}
            </ul>
          )}
          {preview.visualPreparing ? (
            <p>Rouvrez ce lien dans quelques minutes pour le relire.</p>
          ) : (
            <>
              {!preview.visualHeld && (
                <p>
                  <Link href={`/posts/${preview.postId}#image-a-revoir`} className="button primary">
                    {preview.visualFailed ? 'Réessayer dans l’application' : 'Refaire le visuel dans l’application'}
                  </Link>
                </p>
              )}
              <form action={confirm.bind(null, token, preview.contentStamp, true)}>
                <SubmitOnce>{preview.media.length === 0 ? 'Valider sans visuel' : 'Garder cette image et valider'}</SubmitOnce>
              </form>
            </>
          )}
        </div>
      ) : (
        <form action={confirm.bind(null, token, preview.contentStamp, false)}>
          <SubmitOnce className="primary">Confirmer la validation</SubmitOnce>
        </form>
      )}
      <p>
        <Link href={`/posts/${preview.postId}`}>Voir, corriger ou refuser dans l’application</Link>
      </p>
    </main>
  );
}
