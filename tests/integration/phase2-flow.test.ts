import assert from "node:assert/strict"
import test from "node:test"
import { NextRequest } from "next/server"
import { PrismaClient } from "@prisma/client"
import { generateToken, hashPassword } from "../../lib/auth"
import { GET as browseRequests } from "../../app/api/requests/browse/route"
import { GET as listQuotes } from "../../app/api/quotes/route"
import { POST as activatePlan } from "../../app/api/subscription/activate/route"
import { POST as purchaseCredits } from "../../app/api/credits/purchase/route"
import { GET as creditBalance } from "../../app/api/credits/balance/route"
import { commercialOrderService } from "../../lib/services/commercial-order-service"
import { paymentServiceLayer } from "../../lib/services/payment-service"
import { consumeCreditForUnlock, grantPurchasedCredits } from "../../lib/services/credit-service"
import { activateOrRenewSubscription } from "../../lib/services/subscription-service"
import { DELETE as deleteCreditPack } from "../../app/api/admin/credit-packs/[id]/route"

const prisma = new PrismaClient()
const password = "password123"

function authRequest(path: string, token: string, method = "GET", body?: unknown) {
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

let phoneSeq = Math.floor(Math.random() * 1000)

async function createUser(role: "CLIENT" | "TRUCKER" | "ADMIN", options?: { status?: "ACTIVE" | "BLOCKED"; verified?: boolean }) {
  phoneSeq = (phoneSeq + 1) % 10_000_000
  const phone = `8${String(phoneSeq).padStart(7, "0")}`
  const user = await prisma.user.create({
    data: {
      email: `${phone}@wagesse.test`,
      phone,
      password: await hashPassword(password),
      firstName: "Test",
      lastName: role,
      role,
      status: options?.status || "ACTIVE",
      phoneVerified: options?.verified === false ? null : new Date(),
    },
  })
  if (role === "CLIENT") {
    await prisma.customerProfile.create({ data: { userId: user.id, city: "Ouagadougou" } })
  }
  if (role === "TRUCKER") {
    await prisma.truckerProfile.create({ data: { userId: user.id, city: "Ouagadougou", truckerType: "INDEPENDENT_DRIVER" } })
  }
  return user
}

test("un compte bloqué est refusé sur une route protégée", async () => {
  const user = await createUser("CLIENT", { status: "BLOCKED" })
  const token = generateToken(user.id, user.email, "CLIENT")
  const response = await creditBalance(authRequest("/api/credits/balance", token))
  assert.equal(response.status, 401)
})

test("la liste des demandes ne révèle pas le téléphone du client", async () => {
  const client = await createUser("CLIENT")
  const trucker = await createUser("TRUCKER")
  const profile = await prisma.customerProfile.findUniqueOrThrow({ where: { userId: client.id } })
  const request = await prisma.transportRequest.create({
    data: {
      customerId: profile.id,
      materialDescription: "Gravier",
      quantity: 10,
      unit: "TONNES",
      pickupCity: "Ouagadougou",
      dropoffCity: "Koudougou",
      requestedDate: new Date(Date.now() + 86_400_000),
      status: "PUBLISHED",
      publishedAt: new Date(),
    },
  })
  const token = generateToken(trucker.id, trucker.email, "TRUCKER")
  const response = await browseRequests(authRequest("/api/requests/browse", token))
  assert.equal(response.status, 200)
  const payload = await response.json()
  const found = payload.data.requests.find((item: { id: string }) => item.id === request.id)
  assert.ok(found)
  assert.equal(found.customer.user.phone.includes(client.phone), false)
  assert.equal(JSON.stringify(found).includes(client.phone), false)
})

test("le client voit le devis sans crédit et sans le téléphone", async () => {
  const client = await createUser("CLIENT")
  const trucker = await createUser("TRUCKER")
  const customer = await prisma.customerProfile.findUniqueOrThrow({ where: { userId: client.id } })
  const truckerProfile = await prisma.truckerProfile.findUniqueOrThrow({ where: { userId: trucker.id } })
  const vehicle = await prisma.vehicle.create({
    data: {
      truckerId: truckerProfile.id,
      licensePlate: `BF-${trucker.phone}`,
      brand: "Isuzu",
      model: "FVR",
      year: 2020,
      vehicleType: "DUMP_TRUCK_3_AXLES",
      capacityTonnes: 15,
    },
  })
  const request = await prisma.transportRequest.create({
    data: {
      customerId: customer.id,
      materialDescription: "Sable",
      quantity: 5,
      unit: "TONNES",
      pickupCity: "Bobo-Dioulasso",
      dropoffCity: "Ouagadougou",
      requestedDate: new Date(Date.now() + 86_400_000),
      status: "PUBLISHED",
      publishedAt: new Date(),
    },
  })
  await prisma.quote.create({
    data: {
      requestId: request.id,
      truckerId: truckerProfile.id,
      vehicleId: vehicle.id,
      totalPrice: 25000,
      proposedDate: new Date(Date.now() + 86_400_000),
      validUntil: new Date(Date.now() + 172_800_000),
    },
  })
  const token = generateToken(client.id, client.email, "CLIENT")
  const response = await listQuotes(authRequest(`/api/quotes?requestId=${request.id}`, token))
  const payload = await response.json()
  const body = JSON.stringify(payload)
  assert.notEqual(payload.data[0].trucker.user.phone, trucker.phone)
  assert.equal(String(payload.data[0].trucker.user.phone).includes(trucker.phone), false)
  assert.equal(payload.data[0].locked, false)
  assert.equal(payload.data[0].totalPrice, 25000)
  assert.equal(body.includes("locked\":true"), false)
})

test("un forfait payant ne s'active pas sans règlement", async () => {
  const user = await createUser("CLIENT")
  const code = `PAID_${user.phone}`
  await prisma.subscriptionPlan.create({
    data: {
      code,
      name: "Payant test",
      tier: "pro",
      monthlyPrice: 5000,
      monthlyCredits: 10,
      isActive: true,
      isPublished: true,
      benefits: [],
      features: [],
    },
  })
  const token = generateToken(user.id, user.email, "CLIENT")
  const response = await activatePlan(authRequest("/api/subscription/activate", token, "POST", { planCode: code }))
  assert.equal(response.status, 403)
  const customer = await prisma.customerProfile.findUniqueOrThrow({ where: { userId: user.id } })
  const sub = await prisma.subscription.findFirst({ where: { customerId: customer.id, status: "ACTIVE" } })
  assert.equal(sub, null)
})

test("la confirmation sandbox en production n'attribue pas de crédits", async () => {
  const user = await createUser("CLIENT")
  const payment = await prisma.payment.create({
    data: {
      payer: user.id,
      amount: 1000,
      currency: "XOF",
      type: "CREDIT_PURCHASE",
      reference: `PAY-SBX-${user.phone}`,
      providerName: "orange_money",
      status: "PENDING",
      metadata: { sandbox: true, credits: 5, packCode: "TEST" },
    },
  })
  const env = process.env as { NODE_ENV?: string; PAYMENT_PROVIDER?: string }
  const previousEnv = env.NODE_ENV
  const previousProvider = env.PAYMENT_PROVIDER
  env.NODE_ENV = "production"
  env.PAYMENT_PROVIDER = "orange_money_sandbox"
  await assert.rejects(() => paymentServiceLayer.confirm(payment.id, user.id), /SANDBOX_DISABLED/)
  env.NODE_ENV = previousEnv
  env.PAYMENT_PROVIDER = previousProvider
  const fresh = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })
  assert.notEqual(fresh.status, "SUCCESSFUL")
  const wallet = await prisma.creditWallet.findUnique({ where: { userId: user.id } })
  assert.equal(wallet, null)
})

test("le circuit manuel fige la commande et n'attribue qu'une fois", async () => {
  const user = await createUser("TRUCKER")
  const admin = await createUser("ADMIN")
  const code = `PACK_${user.phone}`
  await prisma.creditPack.create({
    data: { code, title: "Pack test", priceXof: 4000, credits: 5, isActive: true, sortOrder: 1 },
  })
  const token = generateToken(user.id, user.email, "CLIENT")
  const created = await purchaseCredits(authRequest("/api/credits/purchase", token, "POST", { packCode: code }))
  assert.equal(created.status, 201)
  const createdBody = await created.json()
  const orderId = createdBody.data.order.id as string
  const pendingWallet = await prisma.creditWallet.findUnique({ where: { userId: user.id } })
  assert.equal(pendingWallet, null)

  await prisma.creditPack.update({ where: { code }, data: { priceXof: 99999, credits: 99 } })
  const stored = await prisma.commercialOrder.findUniqueOrThrow({ where: { id: orderId } })
  assert.equal(stored.status, "PENDING")
  assert.equal(stored.amountXof, 4000)
  assert.equal(stored.credits, 5)

  const adminNote = await prisma.notification.findFirst({
    where: { userId: admin.id, message: { contains: stored.reference } },
  })
  assert.ok(adminNote)

  const [first, second] = await Promise.all([
    commercialOrderService.approve(orderId, admin.id, "règlement reçu"),
    commercialOrderService.approve(orderId, admin.id, "doublon"),
  ])
  assert.equal(first.alreadyProcessed || second.alreadyProcessed, true)
  const wallet = await prisma.creditWallet.findUniqueOrThrow({ where: { userId: user.id } })
  assert.equal(wallet.purchasedBalance, 5)
  assert.equal(wallet.balance, 5)
  const purchases = await prisma.creditTransaction.count({
    where: { walletId: wallet.id, type: "PURCHASE" },
  })
  assert.equal(purchases, 1)

  const again = await commercialOrderService.approve(orderId, admin.id, "encore")
  assert.equal(again.alreadyProcessed, true)
  const after = await prisma.creditWallet.findUniqueOrThrow({ where: { userId: user.id } })
  assert.equal(after.purchasedBalance, 5)

  const userNotice = await prisma.notification.findFirst({
    where: { userId: user.id, title: "Commande approuvée" },
  })
  assert.ok(userNotice)
})

test("un refus n'attribue rien", async () => {
  const user = await createUser("CLIENT")
  const admin = await createUser("ADMIN")
  const code = `PACKR_${user.phone}`
  await prisma.creditPack.create({
    data: { code, title: "Pack refus", priceXof: 1000, credits: 1, isActive: true },
  })
  const order = await commercialOrderService.createCreditPackOrder(user.id, code)
  await commercialOrderService.reject(order.id, admin.id, "règlement non reçu")
  const wallet = await prisma.creditWallet.findUnique({ where: { userId: user.id } })
  assert.equal(wallet, null)
  const fresh = await prisma.commercialOrder.findUniqueOrThrow({ where: { id: order.id } })
  assert.equal(fresh.status, "REJECTED")
})

test("deux déblocages simultanés ne débitent qu'une fois", async () => {
  const user = await createUser("CLIENT")
  const customer = await prisma.customerProfile.findUniqueOrThrow({ where: { userId: user.id } })
  const request = await prisma.transportRequest.create({
    data: {
      customerId: customer.id,
      materialDescription: "Terre",
      quantity: 2,
      unit: "TONNES",
      pickupCity: "Ouagadougou",
      dropoffCity: "Kaya",
      requestedDate: new Date(Date.now() + 86_400_000),
      status: "PUBLISHED",
    },
  })
  await prisma.creditWallet.create({
    data: { userId: user.id, balance: 2, purchasedBalance: 2, subscriptionBalance: 0 },
  })
  const results = await Promise.all([
    consumeCreditForUnlock({
      userId: user.id,
      requestId: request.id,
      amount: 1,
      resolveContacts: async () => [{ truckerId: "x" }],
    }),
    consumeCreditForUnlock({
      userId: user.id,
      requestId: request.id,
      amount: 1,
      resolveContacts: async () => [{ truckerId: "x" }],
    }),
  ])
  assert.equal(results.filter((item) => item.alreadyUnlocked).length >= 1, true)
  const wallet = await prisma.creditWallet.findUniqueOrThrow({ where: { userId: user.id } })
  assert.equal(wallet.purchasedBalance, 1)
  const unlocks = await prisma.contactUnlock.count({ where: { requestId: request.id, unlockedByUserId: user.id } })
  assert.equal(unlocks, 1)
})

async function createPlan(code: string, monthlyPrice: number, monthlyCredits: number) {
  return prisma.subscriptionPlan.create({
    data: {
      code,
      name: code,
      tier: monthlyPrice > 0 ? "pro" : "free",
      monthlyPrice,
      monthlyCredits,
      isActive: true,
      isPublished: true,
      benefits: [],
      features: [],
    },
  })
}

async function subscriptionState(userId: string) {
  const customer = await prisma.customerProfile.findUniqueOrThrow({ where: { userId } })
  const subscription = await prisma.subscription.findFirstOrThrow({
    where: { customerId: customer.id },
    include: { plan: true },
  })
  const wallet = await prisma.creditWallet.findUniqueOrThrow({ where: { userId } })
  const topups = await prisma.creditTransaction.count({
    where: { walletId: wallet.id, type: "SUBSCRIPTION_MONTHLY_TOPUP" },
  })
  return { subscription, wallet, topups }
}

test("réactiver un forfait gratuit pendant son cycle conserve le cycle et le solde", async () => {
  const user = await createUser("CLIENT")
  const code = `FREE_${user.phone}`
  await createPlan(code, 0, 3)
  const token = generateToken(user.id, user.email, "CLIENT")
  const activate = () => activatePlan(authRequest("/api/subscription/activate", token, "POST", { planCode: code }))

  assert.equal((await activate()).status, 200)
  const initial = await subscriptionState(user.id)
  assert.equal(initial.wallet.subscriptionBalance, 3)
  assert.equal(initial.topups, 1)

  await grantPurchasedCredits(prisma, { userId: user.id, credits: 5, idempotencyKey: `test:buy:${user.id}` })
  await prisma.creditWallet.update({
    where: { userId: user.id },
    data: { subscriptionBalance: 1, balance: 6 },
  })

  const responses = await Promise.all([activate(), activate(), activate()])
  assert.deepEqual(responses.map((r) => r.status), [200, 200, 200])
  assert.equal((await activate()).status, 200)

  const after = await subscriptionState(user.id)
  assert.equal(after.subscription.nextPaymentDate?.getTime(), initial.subscription.nextPaymentDate?.getTime())
  assert.equal(after.subscription.startDate.getTime(), initial.subscription.startDate.getTime())
  assert.equal(after.wallet.subscriptionBalance, 1)
  assert.equal(after.wallet.purchasedBalance, 5)
  assert.equal(after.wallet.balance, 6)
  assert.equal(after.topups, 1)
})

test("alterner entre forfaits gratuits ne génère pas de crédits supplémentaires", async () => {
  const user = await createUser("CLIENT")
  const first = `FREE_A_${user.phone}`
  const second = `FREE_B_${user.phone}`
  await createPlan(first, 0, 3)
  await createPlan(second, 0, 4)
  const token = generateToken(user.id, user.email, "CLIENT")
  const activate = (planCode: string) =>
    activatePlan(authRequest("/api/subscription/activate", token, "POST", { planCode }))

  assert.equal((await activate(first)).status, 200)
  const initial = await subscriptionState(user.id)
  for (const planCode of [second, first, second]) {
    assert.equal((await activate(planCode)).status, 200)
  }
  const after = await subscriptionState(user.id)
  assert.equal(after.subscription.plan.code, second)
  assert.equal(after.subscription.nextPaymentDate?.getTime(), initial.subscription.nextPaymentDate?.getTime())
  assert.equal(after.wallet.subscriptionBalance, 3)
  assert.equal(after.topups, 1)
})

test("un forfait gratuit expiré repart sur un nouveau cycle sans toucher aux crédits achetés", async () => {
  const user = await createUser("CLIENT")
  const code = `FREE_${user.phone}`
  await createPlan(code, 0, 3)
  const token = generateToken(user.id, user.email, "CLIENT")
  const activate = () => activatePlan(authRequest("/api/subscription/activate", token, "POST", { planCode: code }))

  assert.equal((await activate()).status, 200)
  await grantPurchasedCredits(prisma, { userId: user.id, credits: 2, idempotencyKey: `test:buy:${user.id}` })
  const initial = await subscriptionState(user.id)
  const past = new Date(Date.now() - 60_000)
  await prisma.subscription.update({ where: { id: initial.subscription.id }, data: { nextPaymentDate: past } })
  await prisma.creditWallet.update({
    where: { userId: user.id },
    data: { subscriptionBalance: 0, subscriptionBalanceExpiresAt: past, balance: 2 },
  })

  assert.equal((await activate()).status, 200)
  const after = await subscriptionState(user.id)
  assert.ok((after.subscription.nextPaymentDate?.getTime() ?? 0) > Date.now())
  assert.equal(after.wallet.subscriptionBalance, 3)
  assert.equal(after.wallet.purchasedBalance, 2)
  assert.equal(after.wallet.balance, 5)
  assert.equal(after.topups, 2)
})

test("un forfait payant validé reste attribué pendant un cycle gratuit en cours", async () => {
  const user = await createUser("CLIENT")
  const free = `FREE_${user.phone}`
  const paid = `PRO_${user.phone}`
  await createPlan(free, 0, 3)
  await createPlan(paid, 5000, 20)
  const token = generateToken(user.id, user.email, "CLIENT")
  assert.equal((await activatePlan(authRequest("/api/subscription/activate", token, "POST", { planCode: free }))).status, 200)

  await activateOrRenewSubscription({ userId: user.id, planCode: paid, idempotencyKey: `test:paid:${user.id}` })
  const after = await subscriptionState(user.id)
  assert.equal(after.subscription.plan.code, paid)
  assert.equal(after.wallet.subscriptionBalance, 20)
  assert.equal(after.topups, 2)
})

test("une commande payante validée après passage du plan à 0 attribue quand même le cycle payé", async () => {
  const user = await createUser("CLIENT")
  const admin = await createUser("ADMIN")
  const free = `FREE_${user.phone}`
  const paid = `PRO_${user.phone}`
  await createPlan(free, 0, 3)
  const paidPlan = await createPlan(paid, 5000, 20)
  const token = generateToken(user.id, user.email, "CLIENT")
  assert.equal((await activatePlan(authRequest("/api/subscription/activate", token, "POST", { planCode: free }))).status, 200)

  const order = await commercialOrderService.createSubscriptionOrder(user.id, paid)
  await prisma.subscriptionPlan.update({ where: { id: paidPlan.id }, data: { monthlyPrice: 0 } })
  await commercialOrderService.approve(order.id, admin.id, "règlement reçu")

  const after = await subscriptionState(user.id)
  assert.equal(after.subscription.plan.code, paid)
  assert.equal(after.wallet.subscriptionBalance, 20)
  assert.equal(after.topups, 2)
})

test("la suppression d'un pack vérifie son usage dans les paiements MySQL", async () => {
  const admin = await createUser("ADMIN")
  const token = generateToken(admin.id, admin.email, "ADMIN")
  const unused = await prisma.creditPack.create({
    data: { code: `UNUSED_${admin.phone}`, title: "Pack libre", priceXof: 1000, credits: 1 },
  })
  const used = await prisma.creditPack.create({
    data: { code: `USED_${admin.phone}`, title: "Pack vendu", priceXof: 1000, credits: 1 },
  })
  await prisma.payment.create({
    data: {
      payer: admin.id,
      amount: 1000,
      currency: "XOF",
      type: "CREDIT_PURCHASE",
      reference: `PACK_${used.code}`,
      providerName: "manual",
      metadata: { packCode: used.code },
    },
  })
  const del = (id: string) =>
    deleteCreditPack(authRequest(`/api/admin/credit-packs/${id}`, token, "DELETE"), { params: Promise.resolve({ id }) })
  const ordered = await prisma.creditPack.create({
    data: { code: `ORDERED_${admin.phone}`, title: "Pack commandé", priceXof: 1000, credits: 1 },
  })
  await commercialOrderService.createCreditPackOrder(admin.id, ordered.code)
  const refused = await prisma.creditPack.create({
    data: { code: `REFUSED_${admin.phone}`, title: "Pack refusé", priceXof: 1000, credits: 1 },
  })
  const refusedOrder = await commercialOrderService.createCreditPackOrder(admin.id, refused.code)
  await prisma.commercialOrder.update({ where: { id: refusedOrder.id }, data: { status: "REJECTED" } })
  assert.equal((await del(unused.id)).status, 200)
  assert.equal((await del(used.id)).status, 409)
  assert.equal((await del(ordered.id)).status, 409)
  assert.equal((await del(refused.id)).status, 200)
  assert.notEqual(await prisma.creditPack.findUnique({ where: { id: used.id } }), null)
  assert.notEqual(await prisma.creditPack.findUnique({ where: { id: ordered.id } }), null)
})

test.after(async () => {
  await prisma.$disconnect()
})
