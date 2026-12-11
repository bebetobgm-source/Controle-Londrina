import express from 'express';
import path from 'path';
import crypto from 'crypto';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { initializeApp, getApps, getApp, cert } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Carregar firestoreDatabaseId do firebase-applet-config.json
const firebaseAppletConfigPath = path.join(__dirname, 'firebase-applet-config.json');
const firebaseAppletConfig = JSON.parse(fs.readFileSync(firebaseAppletConfigPath, 'utf8'));
const databaseId = firebaseAppletConfig.firestoreDatabaseId;

function obterFirebaseAdmin() {
  if (getApps().length > 0) {
    const appExistente = getApp();
    return {
      adminApp: appExistente,
      adminDb: databaseId ? getFirestore(appExistente, databaseId) : getFirestore(appExistente),
      adminAuth: getAuth(appExistente)
    };
  }

  let adminApp;
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    adminApp = initializeApp({
      credential: cert(serviceAccount),
      projectId: serviceAccount.project_id || firebaseAppletConfig.projectId
    });
  } else {
    adminApp = initializeApp({
      projectId: firebaseAppletConfig.projectId
    });
  }

  return {
    adminApp,
    adminDb: databaseId ? getFirestore(adminApp, databaseId) : getFirestore(adminApp),
    adminAuth: getAuth(adminApp)
  };
}

function mapearEventoKiwify(eventoRaw) {
  const ev = String(eventoRaw || '').trim().toLowerCase();
  if (
    [
      'compra_aprovada',
      'order_approved',
      'paid',
      'approved',
      'subscription_renewed'
    ].includes(ev)
  ) {
    return 'active';
  }
  if (['subscription_late', 'late'].includes(ev)) {
    return 'late';
  }
  if (['subscription_canceled', 'canceled'].includes(ev)) {
    return 'canceled';
  }
  if (
    [
      'compra_reembolsada',
      'order_refunded',
      'refunded',
      'chargeback',
      'chargedback'
    ].includes(ev)
  ) {
    return 'refunded';
  }
  return null;
}

function resolverEventoEStatusKiwify(body) {
  const webhookEvent = String(body?.webhook_event_type || '').trim().toLowerCase();
  const statusFromEvent = mapearEventoKiwify(webhookEvent);
  if (statusFromEvent) {
    return { evento: webhookEvent, statusMapeado: statusFromEvent };
  }

  const orderStatus = String(body?.order_status || '').trim().toLowerCase();
  const statusFromOrder = mapearEventoKiwify(orderStatus);
  if (statusFromOrder) {
    return { evento: orderStatus, statusMapeado: statusFromOrder };
  }

  return {
    evento: webhookEvent || orderStatus,
    statusMapeado: null
  };
}

function detectarPlanoKiwify(body) {
  const alvoAnual = String(process.env.KIWIFY_PLANO_ANUAL_ID || '').trim().toLowerCase();
  const candidatos = [
    body?.Subscription?.plan?.id,
    body?.Subscription?.plan?.name,
    body?.Subscription?.plan?.frequency,
    body?.Product?.product_id,
    body?.Product?.product_name,
    body?.plan_id,
    body?.plan_name
  ]
    .filter(Boolean)
    .map(v => String(v).trim().toLowerCase());

  if (alvoAnual && candidatos.some(c => c === alvoAnual || c.includes(alvoAnual))) {
    return 'anual';
  }
  if (!alvoAnual && candidatos.some(c => c.includes('anual') || c.includes('annual') || c.includes('year'))) {
    return 'anual';
  }
  return 'mensal';
}

function calcularCurrentPeriodEnd(proximaCobrancaRaw, plano, statusMapeado) {
  if (proximaCobrancaRaw) {
    const parsed = new Date(proximaCobrancaRaw);
    if (!isNaN(parsed.getTime())) {
      return Timestamp.fromDate(parsed);
    }
  }
  if (statusMapeado === 'active') {
    const dias = plano === 'anual' ? 366 : 31;
    return Timestamp.fromDate(new Date(Date.now() + dias * 24 * 60 * 60 * 1000));
  }
  return null;
}

async function aplicarEventoNaAssinatura(adminDb, familyId, dadosEvento) {
  const subRef = adminDb.collection('subscriptions').doc(familyId);
  const subSnap = await subRef.get();
  const existente = subSnap.exists ? subSnap.data() : {};

  const eventosAnteriores = Array.isArray(existente?.eventosProcessados)
    ? existente.eventosProcessados
    : [];

  const dataReferencia = String(dadosEvento.dataReferencia || '').trim();
  const chaveIdempotencia = `${dadosEvento.orderId}:${dadosEvento.evento}:${dataReferencia}`;
  if (dadosEvento.orderId && eventosAnteriores.includes(chaveIdempotencia)) {
    return { ignoradoPorIdempotencia: true };
  }

  const novosEventos = dadosEvento.orderId
    ? [...eventosAnteriores, chaveIdempotencia].slice(-30)
    : eventosAnteriores.slice(-30);

  const novoPeriodEnd =
    dadosEvento.currentPeriodEnd ||
    existente?.currentPeriodEnd ||
    null;

  const trialEndsAt =
    existente?.trialEndsAt ||
    Timestamp.fromDate(new Date(Date.now() + 7 * 24 * 60 * 60 * 1000));

  await subRef.set(
    {
      status: dadosEvento.status,
      plano: dadosEvento.plano || existente?.plano || 'mensal',
      trialEndsAt,
      currentPeriodEnd: novoPeriodEnd,
      buyerEmail: dadosEvento.buyerEmail || existente?.buyerEmail || '',
      kiwifyOrderId: dadosEvento.orderId || existente?.kiwifyOrderId || '',
      kiwifySubscriptionId: dadosEvento.subscriptionId || existente?.kiwifySubscriptionId || '',
      eventosProcessados: novosEventos,
      updatedAt: Timestamp.now()
    },
    { merge: true }
  );

  return { ignoradoPorIdempotencia: false };
}

const app = express();
const PORT = process.env.PORT || 3000;

// ---------------------------------------------------------------------------
// 1. ROTA WEBHOOK KIWIFY (ANTES do express.static e do fallback '*')
// ---------------------------------------------------------------------------
app.post(
  '/api/kiwify/webhook/:segredo',
  express.raw({ type: '*/*' }),
  async (req, res) => {
    try {
      const segredoEsperado = process.env.KIWIFY_WEBHOOK_SECRET;
      if (!segredoEsperado || req.params.segredo !== segredoEsperado) {
        return res.status(401).json({ ok: false, error: 'Segredo inválido' });
      }

      const rawBuffer = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}), 'utf8');

      // Validação HMAC-SHA1 opcional se vier ?signature= e existir KIWIFY_TOKEN
      const signatureQuery = req.query.signature ? String(req.query.signature) : '';
      if (signatureQuery && process.env.KIWIFY_TOKEN) {
        const hmacHex = crypto
          .createHmac('sha1', process.env.KIWIFY_TOKEN)
          .update(rawBuffer)
          .digest('hex');

        const sigBuf = Buffer.from(signatureQuery, 'utf8');
        const expBuf = Buffer.from(hmacHex, 'utf8');
        if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
          return res.status(401).json({ ok: false, error: 'Assinatura HMAC inválida' });
        }
      }

      let body = {};
      try {
        body = JSON.parse(rawBuffer.toString('utf8') || '{}');
      } catch {
        body = {};
      }

      const { adminDb } = obterFirebaseAdmin();

      const { evento, statusMapeado } = resolverEventoEStatusKiwify(body);
      const buyerEmail = String(body.Customer?.email || body.customer?.email || '').trim().toLowerCase();
      const srcFamilyId = String(body.TrackingParameters?.src || body.tracking_parameters?.src || '').trim();
      const orderId = String(body.order_id || body.id || `ord-${Date.now()}`).trim();
      const subscriptionId = String(body.Subscription?.id || body.subscription_id || '').trim();
      const proximaCobranca = body.Subscription?.next_payment || body.next_payment || null;
      const dataReferencia = String(
        body.Subscription?.next_payment || body.approved_date || body.updated_at || ''
      ).trim();

      // Gravar sempre o corpo recebido em webhookLog/{autoId} com data para depuração
      await adminDb.collection('webhookLog').add({
        data: Timestamp.now(),
        evento,
        orderId,
        buyerEmail,
        srcFamilyId,
        payload: body
      });

      if (!statusMapeado) {
        return res.status(200).json({ ok: true, ignored: true, reason: 'evento_nao_mapeado' });
      }

      const plano = detectarPlanoKiwify(body);
      const currentPeriodEnd = calcularCurrentPeriodEnd(proximaCobranca, plano, statusMapeado);

      // Localizar a família: 1º families/{src}; 2º users onde email == Customer.email
      let targetFamilyId = null;

      if (srcFamilyId) {
        const famSnap = await adminDb.collection('families').doc(srcFamilyId).get();
        if (famSnap.exists) {
          targetFamilyId = srcFamilyId;
        }
      }

      if (!targetFamilyId && buyerEmail) {
        const usersSnap = await adminDb
          .collection('users')
          .where('email', '==', buyerEmail)
          .limit(1)
          .get();

        if (!usersSnap.empty) {
          const userData = usersSnap.docs[0].data();
          if (userData?.familyId) {
            targetFamilyId = userData.familyId;
          }
        }
      }

      const dadosEvento = {
        status: statusMapeado,
        plano,
        currentPeriodEnd,
        buyerEmail,
        orderId,
        subscriptionId,
        evento,
        dataReferencia
      };

      if (!targetFamilyId) {
        await adminDb.collection('pendingPurchases').doc(orderId).set(
          {
            ...dadosEvento,
            createdAt: Timestamp.now()
          },
          { merge: true }
        );
        return res.status(200).json({ ok: true, pending: true, orderId });
      }

      const resultado = await aplicarEventoNaAssinatura(adminDb, targetFamilyId, dadosEvento);
      return res.status(200).json({
        ok: true,
        familyId: targetFamilyId,
        idempotentIgnored: resultado.ignoradoPorIdempotencia
      });
    } catch (err) {
      console.error('Erro no webhook Kiwify:', err);
      return res.status(500).json({ ok: false, error: 'Erro interno ao processar webhook' });
    }
  }
);

// ---------------------------------------------------------------------------
// 2. ROTA POST /api/claim (Valida ID token Firebase e aplica pendingPurchases)
// ---------------------------------------------------------------------------
app.post('/api/claim', express.json(), async (req, res) => {
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token) {
      return res.status(401).json({ ok: false, error: 'Token ausente' });
    }

    const { adminDb, adminAuth } = obterFirebaseAdmin();
    const decoded = await adminAuth.verifyIdToken(token);
    const uid = decoded.uid;
    const email = (decoded.email || '').trim().toLowerCase();

    if (!email) {
      return res.status(200).json({ ok: true, claimed: 0 });
    }

    // Descobrir familyId exclusivamente a partir de users/{uid} (ignora req.body.familyId)
    let familyId = null;
    const userRef = adminDb.collection('users').doc(uid);
    const userSnap = await userRef.get();
    if (userSnap.exists) {
      const uData = userSnap.data();
      if (uData?.familyId) {
        familyId = String(uData.familyId).trim();
      }
      if (uData?.email !== email) {
        await userRef.set({ email }, { merge: true });
      }
    }

    if (!familyId) {
      return res.status(200).json({ ok: true, claimed: 0, reason: 'sem_familia' });
    }

    const pendingSnap = await adminDb
      .collection('pendingPurchases')
      .where('buyerEmail', '==', email)
      .get();

    if (pendingSnap.empty) {
      return res.status(200).json({ ok: true, claimed: 0 });
    }

    let claimedCount = 0;
    for (const docSnap of pendingSnap.docs) {
      const pData = docSnap.data();
      await aplicarEventoNaAssinatura(adminDb, familyId, {
        status: pData.status || 'active',
        plano: pData.plano || 'mensal',
        currentPeriodEnd: pData.currentPeriodEnd || null,
        buyerEmail: email,
        orderId: pData.orderId || docSnap.id,
        subscriptionId: pData.kiwifySubscriptionId || pData.subscriptionId || '',
        evento: pData.evento || 'compra_aprovada',
        dataReferencia: pData.dataReferencia || ''
      });
      await docSnap.ref.delete();
      claimedCount++;
    }

    return res.status(200).json({ ok: true, claimed: claimedCount, familyId });
  } catch (err) {
    console.error('Erro em POST /api/claim:', err);
    return res.status(200).json({ ok: false, claimed: 0 });
  }
});

// ---------------------------------------------------------------------------
// Conversa: entende "mercado 47,90 débito" ou um áudio e devolve os itens já organizados.
// A chave do Gemini fica só na variável de ambiente GEMINI_API_KEY (Hostinger).
// ---------------------------------------------------------------------------
const CATEGORIAS_GASTO_IA = [
  'Mercado', 'Alimentação Fora', 'Combustível', 'Farmácia e Saúde', 'Lazer',
  'Casa e Manutenção', 'Educação', 'Vestuário', 'Outros'
];
const CATEGORIAS_RENDA_IA = [
  'Música & Eventos', 'Freelance & Serviços', 'Vendas & Desapegos',
  'Bônus & Gratificação', 'Rendimentos & Dividendos', 'Outras Rendas Extras'
];
const usoInterpretarPorUsuario = new Map(); // uid -> { inicio, contagem }
const LIMITE_INTERPRETAR_POR_HORA = 80;
let clienteGemini = null;

async function obterGemini() {
  if (!process.env.GEMINI_API_KEY) return null;
  if (!clienteGemini) {
    const { GoogleGenAI } = await import('@google/genai');
    clienteGemini = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      httpOptions: { timeout: 12000, retryOptions: { attempts: 1 } }
    });
  }
  return clienteGemini;
}


const MODELOS_GEMINI = () => [
  process.env.GEMINI_MODEL || 'gemini-flash-lite-latest',
  'gemini-flash-latest',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash'
].filter((m, i, a) => a.indexOf(m) === i);

// Tenta o modelo principal e, se estiver sobrecarregado ou indisponível, cai para os próximos.
async function gerarComFallback(ai, params) {
  let ultimoErro = null;
  const limite = Date.now() + 25000;
  for (const model of MODELOS_GEMINI()) {
    for (let tentativa = 0; tentativa < 2; tentativa++) {
      if (Date.now() > limite) throw ultimoErro || new Error('timeout');
      try {
        const r = await ai.models.generateContent({ ...params, model });
        return { r, model };
      } catch (err) {
        ultimoErro = err;
        const msg = String(err?.message || err);
        const temporario = /\b(503|504|429|500|UNAVAILABLE|DEADLINE_EXCEEDED|RESOURCE_EXHAUSTED|overloaded|high demand|timeout|timed out|aborted)\b/i.test(msg);
        const modeloInvalido = /\b(404|NOT_FOUND)\b/.test(msg);
        if (modeloInvalido) break;
        if (!temporario) throw err;
        if (tentativa === 0) await new Promise(r => setTimeout(r, 600));
        else break;
      }
    }
  }
  throw ultimoErro;
}

const ESQUEMA_INTERPRETACAO = {
  type: 'object',
  properties: {
    transcricao: { type: 'string', description: 'O que a pessoa disse/escreveu, em português, corrigido.' },
    pergunta_saldo: { type: 'boolean', description: 'true se a pessoa só perguntou quanto ainda pode gastar / como está o mês.' },
    itens: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          tipo: { type: 'string', enum: ['gasto', 'renda'] },
          valor: { type: 'number' },
          categoria: { type: 'string' },
          subcategoria: { type: 'string' },
          descricao: { type: 'string', description: 'Curta, 1 a 4 palavras, ex.: "Posto Ipiranga", "X-tudo", "Boticário".' },
          observacao: { type: 'string', description: 'Só para cupom fiscal: itens resumidos, ex.: "Desodorante 39,90; Shampoo 44,90; desconto 9,00".' },
          forma_pagamento: { type: 'string', enum: ['Pix', 'Débito', 'Crédito', 'Dinheiro'] },
          quem: { type: 'string', enum: ['eu', 'Ele', 'Ela', 'Conjunto'] },
          data: { type: 'string', description: 'AAAA-MM-DD' }
        },
        required: ['tipo', 'valor', 'categoria', 'descricao', 'forma_pagamento', 'quem', 'data']
      }
    }
  },
  required: ['itens', 'pergunta_saldo', 'transcricao']
};

// Diagnóstico simples (sem dados de usuário): a chave existe e o Gemini responde?
// Resultado guardado por 5 minutos para não gerar custo.
let diagnosticoGemini = { em: 0, resultado: null };
app.get('/api/interpretar/status', async (req, res) => {
  if (Date.now() - diagnosticoGemini.em < 300000 && diagnosticoGemini.resultado) {
    return res.json(diagnosticoGemini.resultado);
  }
  const modelo = MODELOS_GEMINI()[0];
  const resultado = { chave_configurada: !!process.env.GEMINI_API_KEY, modelo, teste: 'nao_executado' };
  try {
    const ai = await obterGemini();
    if (ai) {
      const { r, model } = await gerarComFallback(ai, { contents: 'Responda só: ok' });
      resultado.teste = (r.text || '').trim().slice(0, 20) || 'vazio';
      resultado.modelo_usado = model;
    }
  } catch (err) {
    resultado.teste = 'erro';
    resultado.detalhe = String(err?.message || err).replace(/key=[^&\s]+/gi, 'key=***').slice(0, 300);
  }
  diagnosticoGemini = { em: Date.now(), resultado };
  return res.json(resultado);
});

app.post('/api/interpretar', express.json({ limit: '6mb' }), async (req, res) => {
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token) return res.status(401).json({ ok: false, erro: 'nao_autenticado' });
    const { adminAuth } = obterFirebaseAdmin();
    const decoded = await adminAuth.verifyIdToken(token);

    const agora = Date.now();
    const uso = usoInterpretarPorUsuario.get(decoded.uid);
    if (!uso || agora - uso.inicio > 3600000) {
      usoInterpretarPorUsuario.set(decoded.uid, { inicio: agora, contagem: 1 });
    } else if (uso.contagem >= LIMITE_INTERPRETAR_POR_HORA) {
      return res.status(429).json({ ok: false, erro: 'limite' });
    } else {
      uso.contagem++;
    }

    const ai = await obterGemini();
    if (!ai) return res.status(503).json({ ok: false, erro: 'sem_chave' });

    const body = req.body || {};
    const texto = typeof body.texto === 'string' ? body.texto.slice(0, 500) : '';
    const audio = body.audio && typeof body.audio.data === 'string' ? body.audio : null;
    const imagem = body.imagem && typeof body.imagem.data === 'string' ? body.imagem : null;
    if (!texto && !audio && !imagem) return res.status(400).json({ ok: false, erro: 'vazio' });
    if (imagem && imagem.data.length > 5_500_000) return res.status(413).json({ ok: false, erro: 'imagem_grande' });
    if (audio && audio.data.length > 5_500_000) return res.status(413).json({ ok: false, erro: 'audio_grande' });

    const hoje = /^\d{4}-\d{2}-\d{2}$/.test(body.hoje || '') ? body.hoje : new Date().toISOString().slice(0, 10);
    const nomeEle = String(body.nomeEle || 'Ele').slice(0, 40);
    const nomeEla = String(body.nomeEla || 'Ela').slice(0, 40);
    const subcats = body.subcategorias && typeof body.subcategorias === 'object' ? body.subcategorias : {};
    const listaSub = CATEGORIAS_GASTO_IA.map(c => {
      const s = Array.isArray(subcats[c]) ? subcats[c].slice(0, 15).map(x => String(x).slice(0, 40)) : [];
      return `- ${c}${s.length ? `: ${s.join(', ')}` : ''}`;
    }).join('\n');

    const instrucao = `Você registra gastos e rendas de um casal brasileiro num app de orçamento.
Hoje é ${hoje}. O casal: "${nomeEle}" (quem = "Ele") e "${nomeEla}" (quem = "Ela").
Interprete a mensagem (texto ou áudio) e devolva os itens.
Regras:
- Um item por valor citado ("x-tudo 38 e coca 8" = 2 itens). Valores em reais.
- Se a pessoa não disse quem gastou, use quem="eu". "Nós", "a gente", "juntos" = "Conjunto".
- tipo "renda" só quando entrou dinheiro (recebi, ganhei, vendi). Senão "gasto".
- Categorias de gasto (use exatamente um destes nomes) e subcategorias:
${listaSub}
- Categorias de renda: ${CATEGORIAS_RENDA_IA.join(', ')}.
- Transporte por app (Uber, 99), ônibus e pedágio: categoria "Combustível".
- forma_pagamento: Pix, Débito, Crédito ou Dinheiro. Se não disse, "Débito" para gasto e "Pix" para renda. "Cartão" sem dizer qual = "Crédito".
- data: AAAA-MM-DD. "ontem" = um dia antes de hoje. Se não disse, hoje.
- Se for só uma pergunta sobre quanto ainda podem gastar, itens = [] e pergunta_saldo = true.
- Se não houver valor nenhum, itens = [].
- Nunca invente valores.
Se vier a FOTO de um cupom fiscal, nota ou comprovante:
- Gere UM item só, com o VALOR TOTAL pago (já com descontos). Não some itens você mesmo se o total estiver impresso.
- descricao = nome curto da loja (ex.: "Boticário", "Atacadão", "Posto Shell").
- data = data da compra impressa no cupom (AAAA-MM-DD).
- forma_pagamento pela linha de pagamento (PIX = Pix, cartão de débito = Débito, crédito = Crédito, dinheiro = Dinheiro).
- categoria pelo tipo de loja e itens (perfumaria, cosméticos e higiene = "Farmácia e Saúde"; supermercado = "Mercado").
- observacao = itens principais com valores, resumidos, até 200 caracteres.
- Ignore CPF, nomes de clientes, chave de acesso e tributos.
- Se a foto não for um comprovante ou estiver ilegível, itens = [].`;

    const partes = [];
    if (audio) partes.push({ inlineData: { mimeType: String(audio.mimeType || 'audio/webm').split(';')[0], data: audio.data } });
    if (imagem) partes.push({ inlineData: { mimeType: String(imagem.mimeType || 'image/jpeg').split(';')[0], data: imagem.data } });
    partes.push({
      text: texto ? `Mensagem: ${texto}` : imagem ? 'Leia o comprovante da foto acima.' : 'A mensagem está no áudio acima.'
    });

    const { r: resposta } = await gerarComFallback(ai, {
      contents: [{ role: 'user', parts: partes }],
      config: {
        systemInstruction: instrucao,
        responseMimeType: 'application/json',
        responseJsonSchema: ESQUEMA_INTERPRETACAO,
        temperature: 0.1
      }
    });
    let dados = {};
    try {
      dados = JSON.parse(resposta.text || '{}');
    } catch {
      dados = {};
    }
    return res.status(200).json({
      ok: true,
      transcricao: typeof dados.transcricao === 'string' ? dados.transcricao.slice(0, 500) : '',
      pergunta_saldo: !!dados.pergunta_saldo,
      itens: Array.isArray(dados.itens) ? dados.itens.slice(0, 10) : []
    });
  } catch (err) {
    const msg = String(err?.message || err);
    console.error('Erro em POST /api/interpretar:', msg.slice(0, 300));
    const status = String(err?.code || err?.errorInfo?.code || '').startsWith('auth/') ? 401 : 500;
    const ocupado = /\b(503|504|429|UNAVAILABLE|DEADLINE_EXCEEDED|RESOURCE_EXHAUSTED|high demand|timeout)\b/i.test(msg);
    return res.status(status).json({ ok: false, erro: ocupado ? 'ocupado' : 'falha' });
  }
});

// ---------------------------------------------------------------------------
// Painel do Dono (/admin): só leitura, só para os e-mails em ADMIN_EMAILS.
// Não devolve valores de gastos, apenas contagens e datas.
// ---------------------------------------------------------------------------
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || 'bebeto.bgm@gmail.com')
  .split(',')
  .map(e => e.trim().toLowerCase())
  .filter(Boolean);
let cacheAdmin = { em: 0, dados: null };

function paraIso(v) {
  if (!v) return null;
  if (typeof v === 'string') return v;
  if (typeof v.toDate === 'function') return v.toDate().toISOString();
  if (v instanceof Date) return v.toISOString();
  return null;
}

app.get('/api/admin/resumo', async (req, res) => {
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token) return res.status(401).json({ ok: false, erro: 'nao_autenticado' });
    const { adminDb, adminAuth } = obterFirebaseAdmin();
    const decoded = await adminAuth.verifyIdToken(token);
    const email = String(decoded.email || '').toLowerCase();
    if (!decoded.email_verified || !ADMIN_EMAILS.includes(email)) {
      return res.status(403).json({ ok: false, erro: 'sem_permissao' });
    }

    if (Date.now() - cacheAdmin.em < 60000 && cacheAdmin.dados && req.query.atualizar !== '1') {
      return res.json(cacheAdmin.dados);
    }

    const [famSnap, subSnap] = await Promise.all([
      adminDb.collection('families').get(),
      adminDb.collection('subscriptions').get()
    ]);
    const subs = {};
    subSnap.forEach(d => {
      subs[d.id] = d.data();
    });

    const casais = await Promise.all(
      famSnap.docs.map(async doc => {
        const f = doc.data() || {};
        const cfg = f.config || {};
        const s = subs[doc.id] || {};
        const lancSnap = await doc.ref.collection('lancamentos').select('data', 'observacao', 'quem').get();
        let ultimo = null;
        let viaConversa = 0;
        let viaFoto = 0;
        const quemLancou = new Set();
        lancSnap.forEach(l => {
          const x = l.data() || {};
          if (x.data && (!ultimo || x.data > ultimo)) ultimo = x.data;
          const obs = String(x.observacao || '');
          if (obs.startsWith('via foto')) viaFoto++;
          else if (obs.startsWith('via conversa')) viaConversa++;
          if (x.quem) quemLancou.add(x.quem);
        });
        const idMs = Number((doc.id.match(/^fam-(\d+)-/) || [])[1]) || null;
        return {
          id: doc.id,
          nome: f.nomeFamilia || [cfg.nome_parceiro_1, cfg.nome_parceiro_2].filter(Boolean).join(' & ') || '(sem nome)',
          email: s.buyerEmail || '',
          criadoEm: paraIso(f.criadoEm) || (idMs ? new Date(idMs).toISOString() : null),
          membros: Array.isArray(f.members) ? f.members.length : 0,
          onboarding: !!cfg.onboarding_concluido,
          mesAtivo: f.mesAtivo || null,
          lancamentos: lancSnap.size,
          ultimoLancamento: ultimo,
          viaConversa,
          viaFoto,
          quemLancou: [...quemLancou],
          assinatura: {
            status: s.status || 'sem_registro',
            plano: s.plano || null,
            trialEndsAt: paraIso(s.trialEndsAt),
            currentPeriodEnd: paraIso(s.currentPeriodEnd)
          }
        };
      })
    );
    casais.sort((a, b) => String(b.criadoEm || '').localeCompare(String(a.criadoEm || '')));

    const agora = Date.now();
    const seteDias = agora - 7 * 86400000;
    const resumo = {
      total: casais.length,
      novos7dias: casais.filter(c => c.criadoEm && Date.parse(c.criadoEm) >= seteDias).length,
      emTeste: casais.filter(c => c.assinatura.status === 'trial' && c.assinatura.trialEndsAt && Date.parse(c.assinatura.trialEndsAt) > agora).length,
      pagantes: casais.filter(c => ['active', 'ativa', 'paid', 'ativo'].includes(String(c.assinatura.status).toLowerCase())).length,
      testeVencido: casais.filter(c => c.assinatura.status === 'trial' && c.assinatura.trialEndsAt && Date.parse(c.assinatura.trialEndsAt) <= agora).length,
      ativados: casais.filter(c => c.lancamentos > 0).length,
      comPar: casais.filter(c => c.membros >= 2).length
    };
    const dados = { ok: true, geradoEm: new Date().toISOString(), resumo, casais };
    cacheAdmin = { em: Date.now(), dados };
    return res.json(dados);
  } catch (err) {
    console.error('Erro em GET /api/admin/resumo:', err?.message || err);
    const status = String(err?.code || err?.errorInfo?.code || '').startsWith('auth/') ? 401 : 500;
    return res.status(status).json({ ok: false, erro: 'falha' });
  }
});

// Proxy do login do Google (Firebase Auth) pelo próprio domínio.
// Assim a tela do Google mostra "Prosseguir para casalnoazul.com.br" em vez do domínio firebaseapp.com.
// Requer no Google Cloud o redirect URI https://casalnoazul.com.br/__/auth/handler (já cadastrado).
const FIREBASE_AUTH_HOST = `https://${firebaseAppletConfig.authDomain}`;
app.all(['/__/auth/*', '/__/firebase/*'], async (req, res) => {
  try {
    const destino = FIREBASE_AUTH_HOST + req.originalUrl;
    const cabecalhos = { ...req.headers };
    delete cabecalhos.host;
    delete cabecalhos.connection;
    delete cabecalhos['content-length'];
    const temCorpo = !['GET', 'HEAD'].includes(req.method);
    const resposta = await fetch(destino, {
      method: req.method,
      headers: cabecalhos,
      body: temCorpo ? req : undefined,
      duplex: temCorpo ? 'half' : undefined,
      redirect: 'manual'
    });
    res.status(resposta.status);
    resposta.headers.forEach((valor, chave) => {
      const k = chave.toLowerCase();
      if (['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(k)) return;
      if (k === 'set-cookie') return;
      res.setHeader(chave, valor);
    });
    const cookies = typeof resposta.headers.getSetCookie === 'function' ? resposta.headers.getSetCookie() : [];
    if (cookies.length) res.setHeader('set-cookie', cookies);
    const corpo = Buffer.from(await resposta.arrayBuffer());
    res.end(corpo);
  } catch (err) {
    console.error('Erro no proxy de autenticação:', err);
    res.status(502).send('Falha temporária no login. Tente novamente.');
  }
});

// Servir os arquivos estáticos gerados pelo Vite (pasta dist)
const distPath = path.join(__dirname, 'dist');
app.use(express.static(distPath));

// Fallback SPA: qualquer requisição retorna o index.html
app.get('*', (req, res) => {
  res.sendFile(path.join(distPath, 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Servidor Express rodando com sucesso na porta ${PORT}`);
});
