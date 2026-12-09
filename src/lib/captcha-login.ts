// ── Etat du captcha Turnstile sur /login d'un studio ──────────────────────
//
// Jusqu'au 09/12/2026, le widget n'avait pas d'etat visible : s'il ne se
// chargeait pas (bloqueur, reseau d'entreprise, navigateur ancien), echouait
// ou expirait, le bouton restait actif et la demande partait SANS jeton. Le
// serveur la refusait (403 « Vérification requise. Rechargez la page. ») et
// l'adherente ne recevait jamais son lien.
//
// Regle desormais : tant qu'il n'y a pas de jeton, le bouton est desactive et
// AUCUNE requete ne part. Si le widget echoue, un message dit quoi faire.

/**
 * - inactif    : pas de cle de site (captcha desactive) — envoi libre.
 * - chargement : script ou defi en cours, pas encore de jeton.
 * - pret       : un jeton valide est disponible.
 * - echec      : script non charge, erreur du widget, ou delai depasse.
 */
export type EtatCaptcha = "inactif" | "chargement" | "pret" | "echec"

/** Delai au-dela duquel un widget sans jeton est considere en echec. */
export const DELAI_CAPTCHA_MS = 15_000

export const MSG_CAPTCHA_ECHEC =
  "Vérification impossible, rechargez la page ou essayez un autre navigateur."
export const MSG_CAPTCHA_ATTENTE = "Vérification de sécurité en cours…"

export function etatInitialCaptcha(cleDeSite: string | undefined): EtatCaptcha {
  return cleDeSite ? "chargement" : "inactif"
}

/** Une demande de lien peut-elle partir dans cet etat ? */
export function peutEnvoyer(etat: EtatCaptcha, jeton: string): boolean {
  if (etat === "inactif") return true
  return etat === "pret" && !!jeton
}

/** Message a afficher sous le champ, ou null. */
export function messageCaptcha(etat: EtatCaptcha): string | null {
  if (etat === "echec") return MSG_CAPTCHA_ECHEC
  if (etat === "chargement") return MSG_CAPTCHA_ATTENTE
  return null
}
