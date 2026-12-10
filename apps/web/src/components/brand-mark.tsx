import type { AgencyBrand } from '@posts-auto/services';
import type { CSSProperties } from 'react';

/**
 * M12 / ROL-03 : la marque d'une agence, vue par les contacts de ses clients à la place de celle de
 * Rostra. Le logo est posé sur une pastille blanche : il reste lisible sur le menu bleu nuit.
 */
export function BrandMark({ brand }: { brand: AgencyBrand }) {
  return brand.logoVersion !== null ? (
    <span className="marque-logo">
      {/* Petit fichier servi par Rostra, déjà à la bonne taille : pas besoin d'optimisation d'image. */}
      <img src={`/logo-agence/${brand.orgId}?v=${brand.logoVersion}`} alt={brand.name} />
    </span>
  ) : (
    <span className="marque-nom">{brand.name}</span>
  );
}

/** Classes à poser sur le conteneur : la couleur ne s'applique que si l'agence en a choisi une. */
export const brandClassName = (brand: AgencyBrand | null): string => (brand === null ? '' : brand.color === null ? 'marque' : 'marque marque-couleur');

/** Couleur de l'agence et sa version foncée, en variables CSS. */
export const brandStyle = (brand: AgencyBrand | null): CSSProperties | undefined =>
  brand?.color != null ? ({ '--marque': brand.color, '--marque-fonce': brand.colorDark } as CSSProperties) : undefined;
