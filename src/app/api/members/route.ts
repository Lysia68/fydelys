import { NextResponse, type NextRequest } from "next/server"
import { createServiceSupabase } from "@/lib/supabase-server"
import { checkAuth } from "@/lib/auth-check"
import { exigerRole, EQUIPE } from "@/lib/roles"
import { checkPlanLimit } from "@/lib/plan-limits"
import { rateLimit, getIP } from "@/lib/rate-limit"
import { logActivity } from "@/lib/activity"
import { envoyerLienConnexion } from "@/lib/lien-connexion"

export const dynamic = "force-dynamic"

// GET /api/members?studioId=xxx
export async function GET(request: NextRequest) {
  const studioId = request.nextUrl.searchParams.get("studioId")
  if (!studioId) return NextResponse.json({ error: "studioId requis" }, { status: 400 })

  const auth = await checkAuth(request, studioId)
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  // Equipe du studio uniquement (garde du 15/11/2026) : checkAuth verifie le
  // studio, pas le role — un ADHERENT du studio passait.
  const refusRole = exigerRole(auth, EQUIPE)
  if (refusRole) return refusRole

  const search = request.nextUrl.searchParams.get("search")
  const db = createServiceSupabase()

  // Une constante par branche : `db.from()` (QueryBuilder) et `.select()`
  // (FilterBuilder) n'ont pas le meme type, une seule variable `let` ne peut
  // pas porter les deux.
  const members = db.from("members")
  const query = search
    // Recherche légère pour la BookingModal
    ? members
      .select("id, first_name, last_name, email, phone")
      .eq("studio_id", studioId)
      .is("deleted_at", null)
      .or(`first_name.ilike.%${search}%,last_name.ilike.%${search}%,email.ilike.%${search}%`)
      .limit(8)
    // Liste complète pour la page Adhérents
    : members
      .select("id, first_name, last_name, email, phone, address, postal_code, city, birth_date, status, credits, credits_total, joined_at, next_payment, notes, subscription_id, profile_complete, profession, facebook, frozen_until, subscriptions(name, period)")
      .eq("studio_id", studioId)
      .is("deleted_at", null)
      .order("last_name")

  const { data, error } = await query
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  // Cache 15s + stale-while-revalidate 30s (les données membres changent peu)
  const res = NextResponse.json({ members: data || [] })
  if (!search) res.headers.set("Cache-Control", "private, s-maxage=15, stale-while-revalidate=30")
  return res
}

// POST /api/members → créer un membre + envoyer invitation magic link
export async function POST(request: NextRequest) {
  const rl = rateLimit(getIP(request), { max: 20, windowSec: 60 })
  if (!rl.ok) return NextResponse.json({ error: "Trop de requêtes" }, { status: 429 })

  const body = await request.json()
  const { studioId, ...payload } = body
  if (!studioId) return NextResponse.json({ error: "studioId requis" }, { status: 400 })

  const auth = await checkAuth(request, studioId)
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  // Equipe du studio uniquement (garde du 15/11/2026) : checkAuth verifie le
  // studio, pas le role — un ADHERENT du studio passait.
  const refusRole = exigerRole(auth, EQUIPE)
  if (refusRole) return refusRole

  // Vérifier limite du plan
  const limit = await checkPlanLimit(studioId, "add_member")
  // `=== false` : voir api/disciplines/route.ts (retrecissement sans strictNullChecks).
  if (limit.ok === false) return NextResponse.json({ error: limit.error, limit: true }, { status: 403 })

  const db = createServiceSupabase()
  const { data: existing } = await db.from("members")
    .select("id").eq("studio_id", studioId).eq("email", payload.email).single()
  if (existing) return NextResponse.json({ error: "EMAIL_EXISTS" }, { status: 409 })

  const { data, error } = await db.from("members")
    .insert({ studio_id: studioId, ...payload })
    .select("id").single()

  if (data?.id) {
    await logActivity(db, { memberId: data.id, studioId, action: "member_created", actorId: (auth as any).user?.id, actorRole: (auth as any).profile?.role || "admin", details: { email: payload.email, name: `${payload.first_name || ""} ${payload.last_name || ""}`.trim() } })
  }

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  // Envoyer une invitation magic link à l'adhérent
  if (payload.email) {
    try {
      const { data: studio } = await db.from("studios").select("slug, name").eq("id", studioId).single()
      if (studio?.slug) {
        // Appel DIRECT (09/12/2026). C'etait un `fetch` vers
        // `${origin}/api/send-magic-link` : sans session ni jeton captcha,
        // donc refuse des que Turnstile etait actif — et `origin` venait de
        // l'en-tete de la requete. L'acces est deja controle plus haut
        // (checkAuth + exigerRole EQUIPE).
        const envoi = await envoyerLienConnexion({ email: payload.email, tenantSlug: studio.slug })
        if (envoi.ok === false) {
          console.warn("[members POST] Magic link envoi échoué pour", payload.email, `(${envoi.status} ${envoi.error})`)
        } else {
          console.log("[members POST] Magic link envoyé à", payload.email, "pour", studio.slug)
        }
      }
    } catch (err: any) {
      // Ne pas bloquer la création si l'envoi échoue
      console.warn("[members POST] Erreur envoi invitation:", err.message)
    }
  }

  return NextResponse.json({ id: data.id })
}

// PATCH /api/members → mettre à jour un membre
export async function PATCH(request: NextRequest) {
  const auth = await checkAuth(request)
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })

  // `studio_id` jamais modifiable ici : un membre ne change pas de studio.
  const { id, payment_mode, studio_id: _ignore, ...updates } = await request.json()
  if (!id) return NextResponse.json({ error: "id requis" }, { status: 400 })

  // ── Garde d'acces (ajoutee le 15/11/2026) ─────────────────────────────
  // Jusqu'ici `checkAuth(request)` etait appele SANS studio : tout compte
  // connecte — d'un autre studio, ou ADHERENT — pouvait modifier n'importe
  // quel membre par son id, champs libres, en cle de service (sans RLS). Un
  // adherent pouvait s'attribuer des credits. Seul l'espace admin
  // (Members.jsx) appelle cette route.
  if ((auth as any).profile?.role === "adherent")
    return NextResponse.json({ error: "Accès refusé" }, { status: 403 })

  const db = createServiceSupabase()

  // Récupérer l'état avant pour journaliser les changements
  const { data: beforeData } = await db.from("members")
    .select("subscription_id, studio_id, first_name, last_name, credits, credits_total, status, frozen_until")
    .eq("id", id).single()
  // Membre d'un autre studio : meme reponse qu'un membre inexistant (on ne
  // confirme pas l'existence d'un id). Le super-admin passe.
  if (!beforeData || ((auth as any).profile?.role !== "superadmin" && beforeData.studio_id !== (auth as any).profile?.studio_id))
    return NextResponse.json({ error: "Membre introuvable" }, { status: 404 })
  const oldSubId: string | null = beforeData?.subscription_id || null
  const member: any = beforeData
  const isSubChange = updates.subscription_id !== undefined && updates.subscription_id !== oldSubId

  const { error } = await db.from("members").update(updates).eq("id", id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  const actorId = (auth as any).user?.id
  const actorRole = (auth as any).profile?.role || "admin"
  const studioId = member?.studio_id

  // Log changements de crédits (hors cas abonnement, géré plus bas)
  if (studioId && (updates.credits !== undefined || updates.credits_total !== undefined) && !isSubChange) {
    const delta = (updates.credits ?? member?.credits ?? 0) - (member?.credits ?? 0)
    if (delta !== 0) {
      await logActivity(db, { memberId: id, studioId, actorId, actorRole, action: delta > 0 ? "credit_add" : "credit_manual", details: { delta, from: member?.credits, to: updates.credits, source: "admin_manual" } })
    }
  }
  // Log changement de statut
  if (studioId && updates.status !== undefined && updates.status !== member?.status) {
    const action = updates.status === "suspendu" ? "member_suspended" : updates.status === "actif" || updates.status === "Actif" ? "member_reactivated" : "member_updated"
    await logActivity(db, { memberId: id, studioId, actorId, actorRole, action, details: { from: member?.status, to: updates.status } })
  }
  // Log gel / dégel
  if (studioId && updates.frozen_until !== undefined && updates.frozen_until !== member?.frozen_until) {
    await logActivity(db, { memberId: id, studioId, actorId, actorRole, action: updates.frozen_until ? "member_frozen" : "member_unfrozen", details: { from: member?.frozen_until, to: updates.frozen_until } })
  }

  // Crédits après éventuel ajout (retournés au client pour rafraîchir l'UI)
  let newCredits: number | undefined
  let newCreditsTotal: number | undefined

  // Formule facturée : celle qu'on assigne, ou — renouvellement — celle que le
  // membre a déjà. Calculée ici car elle décide À LA FOIS du crédit et du paiement.
  const billedSubId: string | null = updates.subscription_id !== undefined
    ? (updates.subscription_id || null)
    : (member?.subscription_id ?? null)

  // Abonnement assigné/changé OU renouvelé (même formule + mode de paiement) :
  // créditer (carnet / séance / once). Avant le 03/12/2026, seul le CHANGEMENT
  // créditait : un renouvellement de la même carte enregistrait le paiement sans
  // ajouter une seule séance (6 paiements en prod, dont 4 le 03/06 pour un même membre).
  // Même condition que l'insert member_payments plus bas : pas de paiement sans
  // séances, pas de séances sans paiement.
  if (member?.studio_id && billedSubId && (isSubChange || payment_mode)) {
    try {
      const { data: sub } = await db.from("subscriptions")
        .select("name, price, period, credits")
        .eq("id", billedSubId).single()

      if (sub) {
        if (isSubChange)
          await logActivity(db, { memberId: id, studioId: member.studio_id, actorId, actorRole, action: "subscription_change", details: { from: oldSubId, to: updates.subscription_id, name: sub.name, price: sub.price } })
        // Ajouter les crédits au membre si c'est un carnet/séance
        const CREDIT_PERIODS = ["séance", "carnet", "once"]
        if (CREDIT_PERIODS.includes(sub.period) && sub.credits && sub.credits > 0) {
          const { data: currentMember } = await db.from("members").select("credits, credits_total").eq("id", id).single()
          if (currentMember) {
            newCredits = (currentMember.credits || 0) + sub.credits
            newCreditsTotal = (currentMember.credits_total || 0) + sub.credits
            await db.from("members").update({ credits: newCredits, credits_total: newCreditsTotal }).eq("id", id)
            await logActivity(db, { memberId: id, studioId: member.studio_id, actorId, actorRole, action: "credit_add", details: { amount: sub.credits, source: "admin_subscription", label: sub.name } })
          }
        }
      }
    } catch (err: any) {
      console.warn("[members PATCH] Erreur abonnement/crédits:", err.message)
    }
  }

  // Enregistrer le paiement dans member_payments — un seul insert serveur (service role).
  // À chaque changement d'abonnement OU dès qu'un mode de paiement est explicitement choisi
  // (renouvellement du même abonnement). NB : la table n'a PAS de colonne subscription_id.
  if (member?.studio_id && billedSubId && (isSubChange || payment_mode)) {
    try {
      const { data: sub } = await db.from("subscriptions").select("name, price").eq("id", billedSubId).single()
      if (sub) {
        await db.from("member_payments").insert({
          studio_id: member.studio_id,
          member_id: id,
          amount: sub.price || 0,
          status: "payé",
          payment_date: new Date().toISOString().slice(0, 10),
          payment_type: payment_mode || "Manuel",
          source: payment_mode ? "manual" : "admin_subscription",
          notes: sub.name || "Abonnement",
        })
        console.log("[members PATCH] member_payments créé pour", id, "—", sub.name, "(", payment_mode || "Manuel", ")")
        await logActivity(db, { memberId: id, studioId: member.studio_id, actorId, actorRole, action: "payment", details: { amount: sub.price || 0, type: payment_mode || "Manuel", source: payment_mode ? "manual" : "admin_subscription", notes: sub.name } })
      }
    } catch (err: any) {
      console.warn("[members PATCH] Erreur création member_payments:", err.message)
    }
  }

  return NextResponse.json({ ok: true, credits: newCredits, credits_total: newCreditsTotal })
}

// DELETE /api/members?id=xxx
export async function DELETE(request: NextRequest) {
  const auth = await checkAuth(request)
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })

  // Un adherent ne supprime personne (garde ajoutee le 15/11/2026 : il pouvait
  // supprimer les membres de son studio, et leur compte de connexion).
  if ((auth as any).profile?.role === "adherent")
    return NextResponse.json({ error: "Accès refusé" }, { status: 403 })

  const id = request.nextUrl.searchParams.get("id")
  if (!id) return NextResponse.json({ error: "id requis" }, { status: 400 })

  const db = createServiceSupabase()
  // Vérifier que le membre appartient au studio du caller
  const { data: member } = await db.from("members").select("studio_id, auth_user_id").eq("id", id).single()
  if (!member || member.studio_id !== auth.studioId) return NextResponse.json({ error: "Accès refusé" }, { status: 403 })

  // Soft delete : marquer deleted_at au lieu de supprimer (historique préservé)
  const { error } = await db.from("members").update({ deleted_at: new Date().toISOString(), status: "suspendu" }).eq("id", id)

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  // Supprimer le compte auth lié (accès espace adhérent) — sauf s'il est encore
  // utilisé par un autre membre actif (même personne inscrite dans un autre studio).
  if (member.auth_user_id) {
    const { data: others } = await db.from("members")
      .select("id")
      .eq("auth_user_id", member.auth_user_id)
      .is("deleted_at", null)
      .neq("id", id)
      .limit(1)
    if (!others || others.length === 0) {
      const { error: authErr } = await db.auth.admin.deleteUser(member.auth_user_id)
      if (authErr) console.warn("[members DELETE] Suppression auth user échouée:", authErr.message)
    }
  }

  await logActivity(db, { memberId: id, studioId: member.studio_id, actorId: (auth as any).user?.id, actorRole: (auth as any).profile?.role || "admin", action: "member_deleted" })
  return NextResponse.json({ ok: true })
}