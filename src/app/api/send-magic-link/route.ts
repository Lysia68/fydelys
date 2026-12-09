import { NextResponse, type NextRequest } from "next/server"
import { createServiceSupabase } from "@/lib/supabase-server"
import { rateLimit, getIP } from "@/lib/rate-limit"
import { checkAuth } from "@/lib/auth-check"
import { estEquipeDuStudio } from "@/lib/roles"
import { verifierTurnstile } from "@/lib/turnstile"
import { envoyerLienConnexion } from "@/lib/lien-connexion"

export const dynamic = "force-dynamic"

// Lien de connexion brande au nom du studio. Deux appelants :
//
// - PUBLIC : la page /login d'un sous-domaine de studio. Protegee par
//   Cloudflare Turnstile (si TURNSTILE_SECRET_KEY est posee) : sans jeton
//   valide, refus 403.
// - EQUIPE : le bouton « Renvoyer lien » de la fiche adherente (Members.jsx),
//   admin/coach/staff du studio ou super-admin en vue studio. Pas de captcha :
//   l'appel est protege par la session et le role. Jusqu'au 09/12/2026 il
//   etait soumis au captcha sans pouvoir en fournir un : 403 a chaque clic.
//
// La creation d'un membre (POST /api/members) n'appelle plus cette route :
// elle appelle `envoyerLienConnexion` directement.

const MSG_VERIF_IMPOSSIBLE =
  "Vérification impossible. Rechargez la page ou essayez un autre navigateur."
const MSG_VERIF_EXPIREE =
  "La vérification a expiré. Réessayez."

/**
 * Vrai si l'appel vient de l'equipe du studio `tenantSlug` (ou d'un
 * super-admin). Sans cookie de session Supabase, on ne demande rien a
 * Supabase : c'est le cas de toutes les adherentes sur /login.
 */
async function appelDeLEquipe(request: NextRequest, tenantSlug: string): Promise<boolean> {
  const aUneSession = request.cookies.getAll().some(c => c.name.startsWith("sb-"))
  if (!aUneSession) return false
  const auth: any = await checkAuth(request)
  if (!auth || "error" in auth) return false
  if (auth.profile?.role === "superadmin") return true
  const { data: studio } = await createServiceSupabase()
    .from("studios").select("id").eq("slug", tenantSlug).single()
  return estEquipeDuStudio(auth, studio?.id)
}

export async function POST(request: NextRequest) {
  // Rate limit strict : max 3 magic links/min par IP
  const ip = getIP(request)
  const rl = rateLimit(ip, { max: 3, windowSec: 60 })
  if (!rl.ok) return NextResponse.json({ error: "Trop de demandes. Réessayez dans quelques instants." }, { status: 429 })

  const { email, tenantSlug, captchaToken } = await request.json().catch(() => ({} as any))

  if (!email || !tenantSlug) {
    return NextResponse.json({ error: "email et tenantSlug requis" }, { status: 400 })
  }

  if (!(await appelDeLEquipe(request, tenantSlug))) {
    const verdict = await verifierTurnstile(captchaToken, ip)
    // Journal : la raison, les codes Turnstile, le studio. JAMAIS le jeton
    // captcha ni, plus bas, le lien de connexion.
    if (verdict.ok === false) {
      if (verdict.raison === "absent") {
        console.warn(`[send-magic-link] captcha refusé : jeton absent (studio=${tenantSlug}, email=${email}). Widget non chargé côté navigateur, ou NEXT_PUBLIC_TURNSTILE_SITE_KEY absente du build ?`)
        return NextResponse.json({ error: MSG_VERIF_IMPOSSIBLE, code: "captcha_absent" }, { status: 403 })
      }
      const codes = verdict.codes.join(",") || "aucun"
      console.warn(`[send-magic-link] captcha refusé : jeton invalide, codes Turnstile=${codes} (studio=${tenantSlug}, email=${email})`)
      const expire = verdict.codes.includes("timeout-or-duplicate")
      return NextResponse.json(
        { error: expire ? MSG_VERIF_EXPIREE : MSG_VERIF_IMPOSSIBLE, code: "captcha_invalide" },
        { status: 403 },
      )
    }
    if (verdict.raison === "injoignable") {
      console.warn(`[send-magic-link] captcha : Cloudflare siteverify injoignable, envoi autorisé (studio=${tenantSlug})`)
    }
  }

  const r = await envoyerLienConnexion({ email, tenantSlug })
  if (r.ok === false) return NextResponse.json({ error: r.error }, { status: r.status })
  return NextResponse.json(r.fallback ? { ok: true, fallback: true } : { ok: true })
}
