// ═══════════════════════════════════════════════════════════════════════════
// avisos-preco.js — Avisos de preço no privado para clientes do Tica Promos.
//
// O cliente cola o link de um produto que quer comprar na página
// ticapromos.com.br/avisos/, diz o preço que espera pagar e ativa os avisos
// mandando uma mensagem pronta (com o número do pedido) para o número dos
// avisos. A partir daí o servidor lê o preço de tempos em tempos e manda uma
// mensagem no privado quando ele cai — principalmente quando chega no alvo.
//
// Regras que não podem quebrar:
//   1. Ninguém recebe mensagem antes de falar com a gente primeiro. O pedido
//      nasce "aguardando" e só vira "ativo" quando chega a mensagem do cliente
//      no número dos avisos. Sem número configurado, nada sai.
//   2. O número dos avisos é exclusivo (apelido aviso-*): DM em volume é o que
//      derruba número, e nenhum número que dispara grupo pode correr esse risco.
//   3. "SAIR" cancela tudo daquele contato, na hora.
//   4. Avisos só dentro da janela. O limite é por alerta, não por pessoa:
//      cada alerta avisa uma vez a cada preço e só volta a avisar quando o
//      preço cai mais (novaQuedaPct) — inclusive no mesmo dia (06/11/2026).
//   5. O preço é relido na montagem da mensagem: se não confirmar, não sai.
//   6. Compra (06/11/2026): COMPREI encerra o alerta (status "comprado"). Uma
//      pergunta "conseguiu comprar?" sai perguntaCompraHoras depois de cada
//      aviso sem resposta — uma por aviso, no máximo uma por pessoa por dia,
//      só na janela. Sem resposta, o alerta segue ativo e nada insiste.
//
// Lojas com leitura de preço: Amazon, Mercado Livre e Shopee (as mesmas do
// monitor de preços). A leitura usa lerPrecoProduto do monitor-precos.js, sem
// gravar na série dele.
//
// Dados (telefones) em sessao/avisos_preco.json, sincronizado com
// davileles/dados/tsp/ (repo privado). Nunca em repo público.
// ═══════════════════════════════════════════════════════════════════════════

import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'fs';
import { createHash } from 'crypto';
import { agendarPush } from './sync-github.js';
import { gerarImagemAviso } from './cartao-aviso.js';
import { lerPrecoProduto, lerPrecosAmazonEmLote, estatisticas as estatisticasMonitor, historicoDe as historicoMonitor } from './monitor-precos.js';

// Amazon sem historico: pede o do Keepa antes de sugerir o preco (1 token,
// espera curta). Import tardio: keepa.js nao pode virar dependencia de boot.
async function garantirHistoricoKeepa(item) {
  if (!item || item.loja !== 'Amazon' || !/^B[A-Z0-9]{9}$/.test(String(item.asin || ''))) return;
  try {
    const st = estatisticasMonitor(item.asin);
    if (st && st.dias >= 30) return;
    const { consultarKeepaAgora } = await import('./keepa.js');
    await consultarKeepaAgora(item.asin, 3000);
  } catch (e) { /* sem Keepa, segue com o que tem */ }
}
import { resolverLinhaVitrine, buscarProdutos as buscarProdutosAmazon, normalizar as normalizarAmazon, buscarAmazonPorTermo, listarCuponsBase, cupomVigente, lerParcelamentoAmazon } from './radar-amazon.js';
import { ehLinkShopee, extrairIdsShopee, buscarProdutoShopee, normalizarShopee, credenciaisShopeeOk, buscarShopeePorTermo } from './radar-shopee.js';
import { ehLinkMl, resolverLinhaVitrineMl, buscarDadosProdutoMl, tokenAffOk, cupomDaPaginaParaCatalogoMl, buscarMlPorTermo } from './radar-ml.js';

const SESSAO_DIR = './sessao';
const ARQ = 'avisos_preco.json';
const TZ_SP = 'America/Sao_Paulo';
const MS_H = 3600000, MS_DIA = 86400000;

const CFG_PADRAO = {
  ativo: true,
  // Apelido da conta que manda os avisos e recebe as ativações. Vazio = a
  // página aceita pedidos e mostra "ativação em breve"; nada é enviado.
  conta: '',
  // Número que aparece na página e no link wa.me (só dígitos, com 55).
  // Vazio = o servidor tenta ler da própria conta conectada.
  numeroPublico: '',
  limitePorCliente: 5,
  janelaIni: 9,          // hora SP (inclusive)
  janelaFim: 21,         // hora SP (exclusive)
  // Sem uso desde 06/11/2026: o limite passou a ser por alerta (só nova
  // queda de novaQuedaPct gera novo aviso). Fica para não quebrar a config gravada.
  avisosPorDia: 1,
  ativacaoDias: 7,       // pedido aguardando ativação expira depois disso
  validadeDias: 90,      // pedido ativo encerra sozinho depois disso
  // Sem preço desejado: avisa quando cair pelo menos isto contra o preço do pedido.
  quedaSemAlvoPct: 10,
  // Com preço desejado ainda não alcançado: avisa uma queda parcial deste tamanho.
  avisarQuedaParcial: true,
  quedaParcialPct: 10,
  // Depois de um aviso, o próximo só sai se cair mais isto contra o avisado.
  novaQuedaPct: 3,
  // De quanto em quanto tempo cada loja é relida (horas).
  intervaloHoras: { 'Amazon': 3, 'Shopee': 3, 'Mercado Livre': 4 },
  // Horário em que as lojas são lidas (hora SP; fim exclusive). Editável no painel.
  leituraIni: 7,
  leituraFim: 23,
  // Espaço entre duas mensagens de aviso (segundos), para não sair em rajada.
  espacoEntreEnviosS: [25, 50],
  // Alerta que chega no alvo (ou queda sem alvo) vira card no bot para ir aos grupos.
  cardGrupos: true,
  // Imagem do aviso: 'cartao' (foto + faixa com o preço), 'foto' (só a foto) ou 'texto'.
  imagemAviso: 'cartao',
  // Pergunta "conseguiu comprar?" depois de um aviso sem resposta (06/11/2026).
  perguntaCompra: true,
  perguntaCompraHoras: 8,
  // Rodízio dos números do Tico (22/11/2026): depois que o link do Tico nos
  // grupos derrubou o tico-02, a conversa nova vai para o número com folga e
  // quem já falou com um número segue sempre nele (roteador
  // ir.ticapromos.com.br/tico no proxy + dono por telefone aqui). Só entra no
  // rodízio o número conectado E com o QR do envio (wa-envio) logado; caiu,
  // sai do rodízio até voltar.
  contas: ['tico-02', 'tico-03', 'tico-04', 'tico-05'],
  // Conversas novas por número por hora: acima disso o roteador prefere outro.
  tetoNovasHora: 25,
  // Dono da conversa fora do ar há mais que isto: o Tico passa a falar com a
  // pessoa por outro número do rodízio (avisando a troca). 0 = só espera.
  reatribuirAposH: 24,
};

const RE_ATIVAR = /pedido\s*n?[ºo°.]?\s*#?\s*(\d{4,6})/i;
const RE_SAIR = /^\s*(sair|parar|pare|cancelar|cancela|stop|descadastrar)\s*[.!]?\s*$/i;
// SAIR 2: para só o alerta 2 da lista que o MEUS ALERTAS mostrou.
const RE_SAIR_UM = /^\s*(?:sair|parar|pare|cancelar|cancela|stop)\s*#?\s*(\d{1,2})\s*[.!]?\s*$/i;
const RE_MEUS = /^\s*(?:meus|minhas|ver)?\s*(?:alertas?|avisos?|lista)(?:\s+de\s+pre[cç]os?)?\s*[.!?]?\s*$/i;
// Cumprimento sozinho ("oi", "bom dia", "olá tico"): resposta fixa, sem IA.
const RE_OI = /^\s*(oi+|ol[aá]|e\s*a[ií]|opa|eae|hey|hello|bom\s+dia|boa\s+tarde|boa\s+noite|tudo\s+bem\??|tudo\s+bom\??)(\s+tico)?\s*[!.?,]*\s*(tudo\s+(bem|bom)\s*\??)?\s*[!.?]*\s*$/i;
const RE_CANCELAR = /^\s*(cancelar|cancela|desisto|deixa\s+pra\s+l[aá]|esquece)\s*[.!]?\s*$/i;
const RE_URL = /https?:\/\/[^\s<>"']+/i;
const RE_OK = /^\s*(ok|okay|sim|pode|isso|beleza|blz|fechado|confirmo|confirmar|quero)\s*[.!]*\s*$/i;
const RE_SEM_ALVO = /^\s*(qualquer|qualquer\s+queda|sem\s+pre[cç]o|tanto\s+faz)\s*[.!]*\s*$/i;
const SITE_ALERTAS = 'ticapromos.com.br/avisos';
// COMPREI / JÁ COMPREI / COMPREI 2 (com ou sem emoji no fim).
const RE_COMPREI = /^\s*(?:sim[\s,.!]*)?(?:eu\s+)?(?:j[aá]\s+)?compr(?:ei|amos)(?:\s+(?:sim|j[aá]))?\s*#?\s*(\d{1,2})?[^\p{L}\p{N}]*$/iu;
// Resposta à pergunta de compra: NÃO / AINDA NÃO / NÃO COMPREI / CONTINUA.
const RE_NAO_COMPREI = /^\s*(?:n[aã]o(?:\s+compr(?:ei|amos))?(?:\s+ainda)?|ainda\s+n[aã]o(?:\s+compr(?:ei|amos))?|n|continua|continue|pode\s+continuar|segue|segue\s+de\s+olho|continua\s+de\s+olho)[^\p{L}\p{N}]*$/iu;
const RE_SIM_COMPRA = /^\s*(?:sim|s|comprei\s+sim|sim\s+comprei|consegui|deu\s+certo)[^\p{L}\p{N}]*$/iu;
const RE_PCT = /^\s*(?:-\s*)?(\d{1,2}(?:[.,]\d+)?)\s*%\s*(?:abaixo|de\s+desconto|off|a\s+menos)?\s*[.!]?\s*$/i;

let _estado = null;
let _deps = {};
let _timerGravar = null;
const _filaEnvio = [];
let _enviando = false;
let _ultimoEnvioEm = 0;
const _ultimaRespostaPorJid = new Map();
const _previaCache = new Map();
const _limiteIp = new Map();
let _varrendo = false;
let _ultimaVarredura = null;

// ── Persistência ─────────────────────────────────────────────────────────────
function caminho() { return SESSAO_DIR + '/' + ARQ; }
function clonar(o) { return JSON.parse(JSON.stringify(o)); }

function estruturar(bruto) {
  const e = bruto && typeof bruto === 'object' ? bruto : {};
  const cfg = { ...clonar(CFG_PADRAO), ...(e.config || {}) };
  cfg.intervaloHoras = { ...CFG_PADRAO.intervaloHoras, ...((e.config || {}).intervaloHoras || {}) };
  if (!Array.isArray(cfg.contas)) cfg.contas = clonar(CFG_PADRAO.contas);
  return {
    config: cfg,
    seq: Number(e.seq) || 0,
    pedidos: Array.isArray(e.pedidos) ? e.pedidos : [],
    produtos: e.produtos && typeof e.produtos === 'object' ? e.produtos : {},
    contatos: Array.isArray(e.contatos) ? e.contatos : [],
    envios: Array.isArray(e.envios) ? e.envios : [],
    cuponsMlVistos: Array.isArray(e.cuponsMlVistos) ? e.cuponsMlVistos : [],
    mensagens: Array.isArray(e.mensagens) ? e.mensagens : [],
    atendimentos: e.atendimentos && typeof e.atendimentos === 'object' ? e.atendimentos : {},
    buscaMl: e.buscaMl && typeof e.buscaMl === 'object' ? e.buscaMl : {},
    boasVindas: e.boasVindas && typeof e.boasVindas === 'object' ? e.boasVindas : {},
    boasVindasGrupos: e.boasVindasGrupos && typeof e.boasVindasGrupos === 'object' ? e.boasVindasGrupos : {},
    gruposPosAlerta: e.gruposPosAlerta && typeof e.gruposPosAlerta === 'object' ? e.gruposPosAlerta : {},
    // Rodízio (22/11/2026): dono de cada conversa ('j:<jid>' / 't:<8 últimos dígitos>'
    // → {conta, em}), desde quando cada número está fora e a carga do dia.
    donos: e.donos && typeof e.donos === 'object' ? e.donos : {},
    foraDesde: e.foraDesde && typeof e.foraDesde === 'object' ? e.foraDesde : {},
    rodizio: e.rodizio && typeof e.rodizio === 'object' ? e.rodizio : { dia: '', porConta: {} },
    // Alerta em criação (o Tico perguntou o preço desejado) — sobrevive a deploy
    // e à troca de número do Tico (23/11/2026).
    criacao: e.criacao && typeof e.criacao === 'object' ? e.criacao : {},
  };
}

export function carregarAvisosPreco() {
  try {
    _estado = estruturar(existsSync(caminho()) ? JSON.parse(readFileSync(caminho(), 'utf-8')) : null);
    try { _criacaoPendente.hidratar(_estado.criacao); } catch (e) {}
  } catch (e) {
    console.warn('[AVISOS] Falha ao ler ' + ARQ + ': ' + e.message);
    if (!_estado) _estado = estruturar(null);
  }
  return _estado;
}

function E() { if (!_estado) carregarAvisosPreco(); return _estado; }

// Histórico durável das mensagens com cada cliente (06/11/2026): o que o Tico
// mandou (aviso, resposta, código) e o que a pessoa escreveu. Painel → botão
// "Conversa" de cada pedido. 60 dias, até 80 por conversa e 6.000 no total.
function registrarMensagem(jid, de, texto, extra = {}) {
  if (!jid || !texto) return;
  const st = E();
  st.mensagens.push({ jid, de, em: new Date().toISOString(), t: String(texto).slice(0, 2000), ...extra });
  const corte = Date.now() - 60 * MS_DIA;
  if (st.mensagens.length > 6000 || Date.parse(st.mensagens[0].em) < corte) {
    st.mensagens = st.mensagens.filter(m => Date.parse(m.em) >= corte).slice(-6000);
  }
  const daConversa = st.mensagens.filter(m => m.jid === jid);
  if (daConversa.length > 80) {
    const sobra = new Set(daConversa.slice(0, daConversa.length - 80));
    st.mensagens = st.mensagens.filter(m => !sobra.has(m));
  }
  gravar();
}

function gravar() {
  clearTimeout(_timerGravar);
  _timerGravar = setTimeout(() => {
    try {
      if (!existsSync(SESSAO_DIR)) mkdirSync(SESSAO_DIR, { recursive: true });
      const tmp = caminho() + '.tmp';
      writeFileSync(tmp, JSON.stringify(E(), null, 1));
      renameSync(tmp, caminho());
      agendarPush(ARQ);
    } catch (e) { console.error('[AVISOS] Falha ao gravar: ' + e.message); }
  }, 1500);
}

// ── Utilitários ──────────────────────────────────────────────────────────────
function horaSP(ts = Date.now()) {
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone: TZ_SP, hour: '2-digit', hour12: false }).format(ts)) % 24;
}
function diaSP(ts = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ_SP }).format(ts);
}
function brl(v) {
  const n = Number(v);
  return Number.isFinite(n) ? 'R$ ' + n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—';
}
function arred(v) { return Math.round(Number(v) * 100) / 100; }
function horaMinSP(ts) {
  return new Intl.DateTimeFormat('pt-BR', { timeZone: TZ_SP, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(ts));
}
function dentroDaJanela(ts = Date.now()) {
  const c = E().config, h = horaSP(ts);
  return h >= c.janelaIni && h < c.janelaFim;
}
function ehFinal(st) { return st === 'cancelado' || st === 'expirado' || st === 'encerrado' || st === 'removido' || st === 'comprado'; }

// Telefone brasileiro em dígitos com 55. Devolve null se não parecer telefone.
export function normalizarTelefone(t) {
  let d = String(t || '').replace(/\D+/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 10 || d.length === 11) d = '55' + d;
  if (!/^55\d{10,11}$/.test(d)) return null;
  return d;
}
// O 9º dígito some em algumas contas antigas: compara as duas formas.
function variantesTelefone(d) {
  const s = String(d || '').replace(/\D+/g, '');
  const out = new Set();
  if (!s) return out;
  out.add(s);
  if (/^55\d{2}9\d{8}$/.test(s)) out.add(s.slice(0, 4) + s.slice(5));
  if (/^55\d{2}\d{8}$/.test(s)) out.add(s.slice(0, 4) + '9' + s.slice(4));
  return out;
}
function digitosDeJid(v) {
  const s = String(v || '');
  if (!s || s.endsWith('@lid') || s.endsWith('@g.us')) return null;
  const d = s.split('@')[0].split(':')[0].replace(/\D+/g, '');
  return d.length >= 10 ? d : null;
}
function mascarar(d) {
  const s = String(d || '');
  return s.length >= 8 ? s.slice(0, 4) + '•••••' + s.slice(-3) : s;
}
function hashIp(ip) { return createHash('sha256').update(String(ip || '')).digest('hex').slice(0, 16); }

function textoDaMensagem(msg) {
  const m = msg?.message || {};
  const em = m.ephemeralMessage?.message || m.viewOnceMessage?.message || m;
  return String(em.conversation || em.extendedTextMessage?.text || em.imageMessage?.caption || '').trim();
}

function novoCodigo() {
  const usados = new Set(E().pedidos.filter(p => !ehFinal(p.status)).map(p => p.codigo));
  for (let i = 0; i < 200; i++) {
    const n = String(1000 + Math.floor(Math.random() * 9000));
    if (!usados.has(n)) return n;
  }
  for (let i = 0; i < 200; i++) {
    const n = String(10000 + Math.floor(Math.random() * 90000));
    if (!usados.has(n)) return n;
  }
  throw new Error('sem código livre');
}

// ── Contatos ativados ────────────────────────────────────────────────────────
// Um contato é quem já mandou mensagem para o número dos avisos. Guardamos o
// JID da conversa (para onde responder) e os números conhecidos dele (para
// reconhecer um pedido novo do mesmo telefone sem pedir nova ativação).
function contatoPorJid(jid) {
  if (!jid) return null;
  return E().contatos.find(c => c.jid === jid) || E().contatos.find(c => Array.isArray(c.jids) && c.jids.includes(jid)) || null;
}
function anotarJid(c, jid) {
  if (!c || !jid) return false;
  if (!Array.isArray(c.jids)) c.jids = [];
  if (c.jids.includes(jid)) return false;
  c.jids.push(jid);
  if (c.jids.length > 10) c.jids = c.jids.slice(-10);
  return true;
}
// 23/11/2026: a mesma pessoa pode chegar por LID (@lid) num Tico e pelo
// telefone noutro. Liga as identidades no contato e completa o telefone dos
// pedidos que ficaram sem (criados por LID sem o número junto).
function vincularPessoa(jid, numeros = []) {
  const c = contatoPorJid(jid) || numeros.map(contatoPorTelefone).find(Boolean);
  if (!c) return null;
  let mudou = anotarJid(c, c.jid) | anotarJid(c, jid);
  if (!Array.isArray(c.numeros)) c.numeros = [];
  for (const n of numeros) for (const v of variantesTelefone(n)) if (!c.numeros.includes(v)) { c.numeros.push(v); mudou = true; }
  if (c.numeros[0]) {
    for (const p of E().pedidos) {
      if (!p.telefone && p.jid && c.jids.includes(p.jid)) { p.telefone = c.numeros[0]; mudou = true; }
    }
  }
  if (mudou) gravar();
  return c;
}
// Todas as identidades (jids) conhecidas da pessoa: contato + pedidos do mesmo telefone.
function jidsDaPessoa(jid, numeros = []) {
  const s = new Set(jid ? [jid] : []);
  const c = contatoPorJid(jid) || numeros.map(contatoPorTelefone).find(Boolean);
  if (c) { if (c.jid) s.add(c.jid); for (const j of c.jids || []) s.add(j); }
  const nums = new Set([...numeros, ...((c && c.numeros) || [])].flatMap(n => [...variantesTelefone(n)]));
  if (nums.size) for (const p of E().pedidos) if (p.jid && [...variantesTelefone(p.telefone)].some(v => nums.has(v))) s.add(p.jid);
  return s;
}
function contatoPorTelefone(tel) {
  const vs = variantesTelefone(tel);
  if (!vs.size) return null;
  return E().contatos.find(c => !c.saiuEm && (c.numeros || []).some(n => vs.has(n))) || null;
}
function registrarContato(jid, numeros, nome) {
  let c = contatoPorJid(jid);
  if (!c) {
    for (const n of numeros) { c = contatoPorTelefone(n); if (c) break; }
  }
  if (!c) { c = { jid, numeros: [], criadoEm: new Date().toISOString() }; E().contatos.push(c); }
  anotarJid(c, c.jid); anotarJid(c, jid);
  c.jid = jid;
  for (const n of numeros) for (const v of variantesTelefone(n)) if (!c.numeros.includes(v)) c.numeros.push(v);
  if (nome && !c.nome) c.nome = String(nome).slice(0, 60);
  c.ultimaMensagemEm = new Date().toISOString();
  c.saiuEm = null;
  return c;
}

function pedidosDoContato(c) {
  if (!c) return [];
  return E().pedidos.filter(p => p.jid === c.jid || (Array.isArray(c.jids) && c.jids.includes(p.jid))
    || (p.status === 'aguardando' && (c.numeros || []).some(n => variantesTelefone(p.telefone).has(n))));
}

// ── Produtos ─────────────────────────────────────────────────────────────────
function chaveDoItem(item) { return item.asin; }

function guardarProduto(item, leitura) {
  const k = chaveDoItem(item);
  const p = E().produtos[k] || { criadoEm: new Date().toISOString(), dias: {} };
  p.asin = item.asin; p.loja = item.loja; p.url = item.url || p.url || '';
  if (item.shopId) p.shopId = String(item.shopId);
  if (item.itemId) p.itemId = String(item.itemId);
  if (leitura?.titulo || item.nome) p.titulo = String(leitura?.titulo || item.nome || p.titulo || '').slice(0, 200);
  if (leitura?.imagem) p.imagem = leitura.imagem;
  if (leitura && Number.isFinite(Number(leitura.preco)) && Number(leitura.preco) > 0) {
    registrarLeitura(p, leitura);
  }
  E().produtos[k] = p;
  return p;
}

function registrarLeitura(p, leitura) {
  const preco = arred(leitura.preco);
  p.ult = { preco, precoDe: leitura.precoDe ? arred(leitura.precoDe) : null, em: new Date().toISOString(), disponivel: leitura.disponivel !== false };
  const d = diaSP();
  p.dias = p.dias || {};
  if (!(d in p.dias) || preco < p.dias[d]) p.dias[d] = preco;
  const corte = diaSP(Date.now() - 95 * MS_DIA);
  for (const k of Object.keys(p.dias)) if (k < corte) delete p.dias[k];
  // Leituras recentes (para a régua da página antes de juntar dias): entra
  // quando o preço muda ou passou 3 h da última; guarda as 60 últimas.
  p.leituras = Array.isArray(p.leituras) ? p.leituras : [];
  const ul = p.leituras[p.leituras.length - 1];
  if (!ul || ul.p !== preco || Date.now() - Date.parse(ul.em) >= 3 * MS_H) {
    p.leituras.push({ em: p.ult.em, p: preco });
    if (p.leituras.length > 60) p.leituras = p.leituras.slice(-60);
  }
  p.lidoEm = p.ult.em;
  p.falhas = 0; p.falhaMotivo = null; p.falhaEm = null;
}

// Leitura que falhou (25/11/2026). Regra do Davi: "sem oferta na loja" só
// quando a loja mostra que não há oferta; quando nós é que não conseguimos ler
// (extensão sem resposta, página sem preço, API fechada), o texto diz isso e o
// último preço lido continua valendo. Falha de leitura não conta como leitura:
// o produto é tentado de novo em FALHA_RETENTAR_MS, não no intervalo da loja.
const FALHA_RETENTAR_MS = 60 * 60000;
function anotarFalhaLeitura(p, motivo, { semOferta = false } = {}) {
  p.falhas = (p.falhas || 0) + 1;
  p.falhaMotivo = motivo;
  const agora = new Date().toISOString();
  if (semOferta) { p.lidoEm = agora; p.falhaEm = null; }
  else p.falhaEm = agora;
}
function motivoDaFalhaLeitura(e) {
  if (e?.semOfertaLoja) return 'sem oferta na loja (fora do catálogo de afiliados da Shopee)';
  const m = String(e?.message || e || '');
  if (/ML_SO_API|nao cobre este anuncio|pagina/i.test(m)) return 'não consegui ler o preço agora (a página do Mercado Livre não abriu pela extensão) — mantido o último preço lido';
  return 'não consegui ler o preço agora (' + m.slice(0, 80) + ') — mantido o último preço lido';
}

function itemDoProduto(p) {
  return { asin: p.asin, loja: p.loja, url: p.url, shopId: p.shopId || null, itemId: p.itemId || null, nome: p.titulo || '' };
}

// Histórico de preço para a sugestão realista: série do monitor (se o produto
// já está vigiado) + a nossa própria série de avisos.
function historicoParaSugestao(asin) {
  const out = { min90: null, mediana30: null, dias: 0, fonte: null };
  try {
    const st = estatisticasMonitor(asin);
    if (st && st.dias >= 7) {
      out.min90 = st.min90; out.mediana30 = st.mediana30; out.dias = st.dias; out.fonte = 'monitor';
    }
  } catch (e) {}
  const p = E().produtos[asin];
  if (p?.dias) {
    const corte = diaSP(Date.now() - 90 * MS_DIA);
    const v = Object.entries(p.dias).filter(([d]) => d >= corte).map(([, x]) => x);
    if (v.length >= 7 && (!out.dias || v.length > out.dias)) {
      out.min90 = Math.min(...v); out.dias = v.length; out.fonte = 'avisos';
    }
  }
  return out;
}

export function sugestaoDePreco(precoAtual, hist) {
  const atual = Number(precoAtual);
  if (!(atual > 0)) return null;
  // Menor preço recente, se for uma queda plausível (até 30% abaixo do atual).
  if (hist?.min90 && hist.min90 < atual && hist.min90 >= atual * 0.7) {
    return { valor: arred(Math.floor(hist.min90)), motivo: 'menor preço dos últimos ' + Math.min(90, hist.dias) + ' dias' };
  }
  // Hoje já é o menor preço do período: 10% abaixo seria um valor que o produto
  // nunca atingiu. Sugere um passo curto (5%), alcançável numa queda comum.
  if (hist?.min90 && hist.min90 >= atual) {
    return { valor: arred(Math.floor(atual * 0.95)), motivo: '5% abaixo de hoje, que já é o menor preço dos últimos ' + Math.min(90, hist.dias) + ' dias' };
  }
  return { valor: arred(Math.floor(atual * 0.9)), motivo: '10% abaixo do preço atual' };
}

// ── Leitura do link (prévia da página) ──────────────────────────────────────
async function resolverLink(url) {
  const u = String(url || '').trim();
  if (!/^https?:\/\//i.test(u)) return { erro: 'Cole o link completo do produto (começando com https://).' };

  if (ehLinkShopee(u)) {
    if (!credenciaisShopeeOk()) return { erro: 'Ainda não conseguimos ler produtos da Shopee. Tente mais tarde.' };
    const ids = await extrairIdsShopee(u);
    if (!ids.length) return { erro: 'Esse link da Shopee não é de um produto. Abra o produto e copie o link de novo.' };
    const node = await buscarProdutoShopee(ids[0]);
    if (!node) return { erro: 'Não encontramos esse produto da Shopee. Ele pode estar indisponível.' };
    const p = normalizarShopee(node);
    const item = { asin: 'SHOPEE-' + ids[0].shopId + '-' + ids[0].itemId, loja: 'Shopee',
                   shopId: String(ids[0].shopId), itemId: String(ids[0].itemId),
                   url: node.productLink || node.offerLink || u, nome: p.titulo };
    return { item, leitura: { preco: p.preco, precoDe: p.precoDe, disponivel: p.disponivel, titulo: p.titulo, imagem: p.imagemUrl || null } };
  }

  if (ehLinkMl(u)) {
    if (!tokenAffOk()) return { erro: 'Ainda não conseguimos ler produtos do Mercado Livre. Tente mais tarde.' };
    const r = await resolverLinhaVitrineMl(u);
    if (!r || r.erro) return { erro: 'Não conseguimos identificar esse produto do Mercado Livre. Abra o produto e copie o link de novo.' };
    // O título do card do perfil social vem com o preço colado no fim ("… - R$ 56,09").
    const nomeMl = String(r.nome || '').replace(/\s*[-–|]\s*R\$\s*[\d.,]+\s*$/, '').trim();
    const item = { asin: r.asin, loja: 'Mercado Livre', url: r.url, nome: nomeMl };
    let leitura = null;
    try {
      const l = await lerPrecoProduto(item);
      leitura = { preco: l.preco, precoDe: l.precoDe, disponivel: l.disponivel, titulo: l.titulo || nomeMl };
    } catch (e) { console.warn('[AVISOS] Prévia ML sem preço (' + r.asin + '): ' + e.message); }
    try {
      const d = await buscarDadosProdutoMl(r.url, { id: r.asin });
      if (d?.imagem) leitura = { ...(leitura || {}), imagem: d.imagem };
      if (!leitura?.preco && d?.preco) leitura = { ...(leitura || {}), preco: d.preco, precoDe: d.precoDe, titulo: d.titulo || nomeMl, disponivel: d.disponivel !== false };
    } catch (e) {}
    return { item, leitura };
  }

  // Mesmos domínios do REGEX_URL_AMAZON do radar: inclui os encurtadores
  // amzn.to, amzn.eu, a.co e link.amazon (este último ficava de fora).
  if (/(?:^|\/\/|\.)(?:amazon\.com(?:\.br)?|amzn\.to|amzn\.eu|a\.co|link\.amazon(?:\.com)?)\//i.test(u)) {
    const r = await resolverLinhaVitrine(u);
    if (!r || r.erro) return { erro: 'Não conseguimos identificar esse produto da Amazon. Abra o produto e copie o link de novo.' };
    const brutos = await buscarProdutosAmazon([r.asin]);
    const p = brutos?.[0] ? normalizarAmazon(brutos[0]) : null;
    if (!p) return { erro: 'Esse produto da Amazon não está disponível para acompanhamento.' };
    const item = { asin: r.asin, loja: 'Amazon', url: r.url, nome: p.titulo || r.nome };
    return { item, leitura: { preco: p.preco, precoDe: p.precoDe, disponivel: p.disponivel, titulo: p.titulo, imagem: p.imagemUrl || null } };
  }

  return { erro: 'Por enquanto acompanhamos produtos da Amazon, do Mercado Livre e da Shopee.' };
}

function limitarIp(ip, chave, max, janelaMs) {
  const k = chave + ':' + hashIp(ip);
  const agora = Date.now();
  const v = (_limiteIp.get(k) || []).filter(t => agora - t < janelaMs);
  if (v.length >= max) { _limiteIp.set(k, v); return false; }
  v.push(agora); _limiteIp.set(k, v);
  if (_limiteIp.size > 5000) { const primeira = _limiteIp.keys().next().value; _limiteIp.delete(primeira); }
  return true;
}

export async function previaDoLink(url, ip) {
  if (!E().config.ativo) return { ok: false, erro: 'Os avisos de preço estão pausados no momento.' };
  if (!limitarIp(ip, 'previa', 30, MS_H)) return { ok: false, erro: 'Muitas consultas seguidas. Espere alguns minutos e tente de novo.' };
  const chaveCache = String(url || '').trim();
  const c = _previaCache.get(chaveCache);
  if (c && Date.now() - c.em < 20 * 60000) return c.resp;

  let r;
  try { r = await resolverLink(url); }
  catch (e) {
    console.warn('[AVISOS] Prévia falhou: ' + e.message);
    return { ok: false, erro: 'Não conseguimos ler esse link agora. Tente de novo em instantes.' };
  }
  if (r.erro) return { ok: false, erro: r.erro };
  const { item, leitura } = r;
  const preco = Number(leitura?.preco);
  await garantirHistoricoKeepa(item);
  const hist = historicoParaSugestao(item.asin);
  const resp = {
    ok: true,
    produto: {
      chave: item.asin, loja: item.loja,
      titulo: String(leitura?.titulo || item.nome || '').slice(0, 200),
      imagem: leitura?.imagem || null,
      preco: preco > 0 ? arred(preco) : null,
      disponivel: leitura?.disponivel !== false && preco > 0,
    },
    historico: hist.dias ? { min90: hist.min90, dias: hist.dias } : null,
    sugestao: preco > 0 ? sugestaoDePreco(preco, hist) : null,
  };
  // Guarda o item resolvido para o pedido não precisar ler o link de novo.
  _previaCache.set(chaveCache, { em: Date.now(), resp, item, leitura });
  if (_previaCache.size > 300) _previaCache.delete(_previaCache.keys().next().value);
  return resp;
}

// ── Número dos avisos ────────────────────────────────────────────────────────
// ── Rodízio dos números do Tico (22/11/2026) ────────────────────────────────
const TICO_ROTEADOR = process.env.TICO_ROTEADOR || 'https://ir.ticapromos.com.br/tico';
const TEXTO_TROCA = 'Oi! Aqui é o Tico, do Tica Promos 🐦\n\nO número que você usava comigo saiu do ar, então seus alertas de preço agora chegam por este aqui. Salve como *Tico — Tica Promos* para não perder nenhum aviso.';

function poolContas() {
  const c = E().config;
  const out = [];
  for (const a of (Array.isArray(c.contas) ? c.contas : [])) {
    const s = String(a || '').trim().toLowerCase();
    if (s && s !== 'principal' && !/^camp-/.test(s) && !out.includes(s)) out.push(s);
  }
  if (!out.length && c.conta) out.push(String(c.conta).trim());
  return out;
}
// Número apto = Baileys conectado + QR do envio (wa-envio) logado. Guarda
// desde quando cada número está fora (para a troca de dono depois de reatribuirAposH).
function contaApta(a) {
  if (!a) return false;
  let ok = false;
  try { ok = _deps.contaApta ? !!_deps.contaApta(a) : !!_deps.contaConectada?.(a); } catch (e) { ok = false; }
  const fd = E().foraDesde;
  if (ok) { if (fd[a]) { delete fd[a]; gravar(); } }
  else if (!fd[a]) { fd[a] = new Date().toISOString(); gravar(); }
  return ok;
}
function contasAptas() { return poolContas().filter(contaApta); }
function chavesDono(jid, numeros = []) {
  const ks = [];
  if (jid) ks.push('j:' + jid);
  const nums = [...numeros, digitosDeJid(jid), ...((contatoPorJid(jid) || {}).numeros || [])];
  for (const n of nums) {
    const d = String(n || '').replace(/\D/g, '');
    if (d.length >= 10) ks.push('t:' + d.slice(-8));
  }
  return [...new Set(ks)];
}
function donoDe(jid, numeros = []) {
  const d = E().donos;
  let melhor = null;
  for (const k of chavesDono(jid, numeros)) {
    const v = d[k];
    if (v && v.conta && (!melhor || Date.parse(v.em || 0) > Date.parse(melhor.em || 0))) melhor = v;
  }
  return melhor;
}
function definirDono(jid, numeros, conta, extra = {}) {
  if (!jid || !conta) return;
  const d = E().donos;
  const atual = donoDe(jid, numeros);
  const agora = new Date().toISOString();
  // Mesmo dono há pouco: não regrava a cada mensagem.
  if (atual && atual.conta === conta && !Object.keys(extra).length && Date.now() - Date.parse(atual.em || 0) < 6 * MS_H) return;
  const v = { conta, em: agora, ...(atual && atual.conta === conta && atual.trocaEm ? { trocaEm: atual.trocaEm } : {}), ...extra };
  for (const k of chavesDono(jid, numeros)) d[k] = v;
  const ks = Object.keys(d);
  if (ks.length > 30000) {
    ks.sort((a, b) => Date.parse(d[a].em || 0) - Date.parse(d[b].em || 0));
    for (const k of ks.slice(0, ks.length - 25000)) delete d[k];
  }
  gravar();
}
function rodizioHoje() {
  const r = E().rodizio;
  const dia = diaSP();
  if (r.dia !== dia) { r.dia = dia; r.porConta = {}; }
  return r;
}
// Escolhe o número de uma conversa nova: o que já é da pessoa (cookie do
// roteador) se estiver apto; senão o apto com menos conversas novas no dia,
// preferindo quem está abaixo do teto da hora. Nunca recusa: sem folga em
// ninguém, vai o menos carregado.
function escolherConta({ atual = '', contar = true } = {}) {
  const aptas = contasAptas();
  if (!aptas.length) return null;
  const a0 = String(atual || '').trim().toLowerCase();
  if (a0 && aptas.includes(a0)) return a0;
  const r = rodizioHoje();
  const h = String(horaSP());
  const teto = Number(E().config.tetoNovasHora) || 0;
  const carga = a => r.porConta[a] || { dia: 0, hora: {} };
  const esc = aptas.slice().sort((x, y) => {
    const cx = carga(x), cy = carga(y);
    const hx = cx.hora[h] || 0, hy = cy.hora[h] || 0;
    const ox = teto && hx >= teto ? 1 : 0, oy = teto && hy >= teto ? 1 : 0;
    return (ox - oy) || (cx.dia - cy.dia) || (hx - hy) || x.localeCompare(y);
  })[0];
  if (contar) {
    const cc = r.porConta[esc] = r.porConta[esc] || { dia: 0, hora: {} };
    cc.dia++; cc.hora[h] = (cc.hora[h] || 0) + 1;
    gravar();
  }
  return esc;
}
// GET /avisos-preco/rodizio — usado pelo roteador ir.ticapromos.com.br/tico.
export function rotearTico({ atual = '', contar = true } = {}) {
  const conta = escolherConta({ atual, contar });
  if (!conta) return { ok: false, erro: 'nenhum número do Tico conectado' };
  const numero = normalizarTelefone(_deps.numeroDaConta?.(conta));
  if (!numero) return { ok: false, erro: 'número de ' + conta + ' não lido' };
  return { ok: true, conta, numero, numeroFormatado: formatarTelefone(numero) };
}
// ── Mesmo número para alertas e inclusão do CDV (22/11/2026) ────────────────
// A inclusão nos grupos do CDV (inclusao-cdv.js) roda nos mesmos números do
// rodízio do Tico e usa o mesmo dono por pessoa: quem fala com um tico nos
// alertas faz a inclusão por ele, e vice-versa.
export function contasDoRodizioTico() { return poolContas(); }
export function contaAptaTico(conta) { return contaApta(String(conta || '').trim().toLowerCase()); }
export function registrarDonoTico(jid, numeros = [], conta) {
  try { definirDono(jid, (numeros || []).map(digitosDeJid).filter(Boolean), conta); } catch (e) {}
}
// Número para uma mensagem que o servidor começa (boas-vindas, Balcão): o dono
// da pessoa se estiver apto; senão o número do rodízio com mais folga (e ele
// passa a ser o dono). null = nenhum número apto agora.
export function contaParaPessoaTico(jid, telefone = '') {
  try {
    const nums = [telefone].map(digitosDeJid).filter(Boolean);
    const dono = donoDe(jid, nums);
    if (dono && dono.conta && contaApta(dono.conta)) return dono.conta;
    const conta = escolherConta({ contar: true });
    if (conta) definirDono(jid, nums, conta);
    return conta || null;
  } catch (e) { return null; }
}
function estadoRodizio() {
  const r = rodizioHoje();
  return poolContas().map(a => {
    const apta = contaApta(a);
    let numero = null; try { numero = normalizarTelefone(_deps.numeroDaConta?.(a)); } catch (e) {}
    const donos = new Set(Object.entries(E().donos).filter(([k, v]) => k.startsWith('t:') && v.conta === a).map(([k]) => k)).size;
    return { apelido: a, apta, numero: numero ? formatarTelefone(numero) : null, foraDesde: E().foraDesde[a] || null,
      novasHoje: (r.porConta[a] || {}).dia || 0, conversas: donos };
  });
}
// Para qual número vai uma mensagem da fila (null = nenhum pode agora).
function contaParaEnvio(item) {
  const c = E().config;
  const dono = donoDe(item.jid);
  // Sem dono gravado = conversa de antes do rodízio: era do número único (c.conta).
  const conta = item.conta || (dono && dono.conta) || c.conta || null;
  if (conta && contaApta(conta)) return { conta, troca: false };
  const limite = (Number(c.reatribuirAposH) || 0) * MS_H;
  const fora = conta ? Date.parse(E().foraDesde[conta] || '') : NaN;
  if (!conta || (limite > 0 && fora && Date.now() - fora > limite)) {
    const nova = escolherConta({ contar: false });
    if (nova) return { conta: nova, troca: !!conta };
  }
  return null;
}

export function numeroDosAvisos() {
  const c = E().config;
  // Com rodízio: o número de um Tico que está no ar (o principal dos avisos se apto).
  const aptas = contasAptas();
  const pref = aptas.includes(c.conta) ? c.conta : (escolherConta({ contar: false }) || null);
  if (pref) { try { const n = normalizarTelefone(_deps.numeroDaConta?.(pref)); if (n) return n; } catch (e) {} }
  if (!c.conta) return null;
  const fixo = normalizarTelefone(c.numeroPublico);
  if (fixo) return fixo;
  try { return normalizarTelefone(_deps.numeroDaConta?.(c.conta)) || null; } catch (e) { return null; }
}

function linkAtivacao(codigo) {
  const n = numeroDosAvisos();
  if (!n) return null;
  // Sem emoji: o wa.me troca caractere fora do plano básico por "�". Igual ao da página.
  const texto = 'Oi, Tico! Quero receber os alertas de preço do Tica Promos (pedido ' + codigo + ')';
  // Pelo roteador (22/11/2026): a pessoa cai no Tico dela ou no que tem folga.
  if (TICO_ROTEADOR) return TICO_ROTEADOR + '?text=' + encodeURIComponent(texto);
  return 'https://wa.me/' + n + '?text=' + encodeURIComponent(texto);
}

export function infoPublica() {
  const c = E().config;
  const n = numeroDosAvisos();
  return {
    ok: true, ativo: !!c.ativo, ativacaoDisponivel: !!n,
    numero: n, numeroFormatado: n ? formatarTelefone(n) : null,
    limitePorCliente: c.limitePorCliente,
  };
}

function formatarTelefone(d) {
  const s = String(d || '');
  const m = /^55(\d{2})(\d{4,5})(\d{4})$/.exec(s);
  return m ? '(' + m[1] + ') ' + m[2] + '-' + m[3] : s;
}

// ── Pedido (formulário) ─────────────────────────────────────────────────────
export async function criarPedido(body, ip) {
  const c = E().config;
  if (!c.ativo) return { ok: false, erro: 'Os avisos de preço estão pausados no momento.' };
  if (body?.site) return { ok: true, codigo: '0000' };   // honeypot: robô preenche
  if (!limitarIp(ip, 'pedido', 12, MS_DIA)) return { ok: false, erro: 'Você já fez muitos pedidos hoje. Tente amanhã.' };

  const nome = String(body?.nome || '').trim().replace(/\s+/g, ' ').slice(0, 60);
  const telefone = normalizarTelefone(body?.telefone);
  const url = String(body?.url || '').trim();
  if (!nome) return { ok: false, erro: 'Diga seu nome.' };
  if (!telefone) return { ok: false, erro: 'Confira o WhatsApp: DDD + número, só números.' };
  if (body?.aceite !== true) return { ok: false, erro: 'Marque que aceita receber os avisos no WhatsApp.' };

  const vsTel = variantesTelefone(telefone);
  const abertos = E().pedidos.filter(p => !ehFinal(p.status) && [...variantesTelefone(p.telefone)].some(v => vsTel.has(v)));
  if (abertos.length >= c.limitePorCliente) {
    return { ok: false, erro: 'Você já acompanha ' + abertos.length + ' produtos, o máximo por pessoa. Para trocar, mande SAIR no WhatsApp e peça de novo.' };
  }
  if (E().pedidos.filter(p => p.status === 'aguardando').length > 2000) {
    return { ok: false, erro: 'Muitos pedidos no momento. Tente de novo mais tarde.' };
  }

  // Pedido pelo NOME: sem link, ou com link que não deu para ler. Fica para
  // avaliação no painel (vincular o link certo depois); não é monitorado até lá.
  const produtoTexto = String(body?.produtoTexto || '').trim().replace(/\s+/g, ' ').slice(0, 200);
  let cache = null;
  if (url) {
    cache = _previaCache.get(url);
    if (!cache || Date.now() - cache.em > 30 * 60000) {
      const prev = await previaDoLink(url, ip);
      if (!prev.ok && !produtoTexto) return prev;
      cache = prev.ok ? _previaCache.get(url) : null;
    }
  }
  const { item, leitura } = cache || {};
  if (!item) {
    if (produtoTexto.length < 3) return { ok: false, erro: url ? 'Não conseguimos ler esse link. Escreva o nome do produto que a gente procura.' : 'Escreva o nome do produto.' };
    return criarPedidoPorNome({ nome, telefone, produtoTexto, url, body, ip, abertos });
  }

  if (abertos.some(p => p.produto === item.asin)) {
    return { ok: false, erro: 'Você já pediu aviso desse produto.' };
  }

  const precoAtual = Number(leitura?.preco) > 0 ? arred(leitura.preco) : null;
  let alvo = body?.precoAlvo === '' || body?.precoAlvo == null ? null : Number(String(body.precoAlvo).replace(/\./g, '').replace(',', '.'));
  if (alvo != null && !(alvo > 0)) alvo = null;
  if (alvo != null && precoAtual && alvo >= precoAtual) alvo = null;   // alvo acima do atual não faz sentido

  guardarProduto(item, leitura);

  const contato = contatoPorTelefone(telefone);
  const codigo = novoCodigo();
  const agora = new Date().toISOString();
  const pedido = {
    id: 'AV' + (++E().seq),
    codigo, nome, telefone,
    produto: item.asin, loja: item.loja,
    titulo: String(leitura?.titulo || item.nome || '').slice(0, 200),
    precoInicial: precoAtual, precoAlvo: alvo != null ? arred(alvo) : null,
    status: contato ? 'ativo' : 'aguardando',
    jid: contato ? contato.jid : null,
    criadoEm: agora, ativadoEm: contato ? agora : null,
    expiraEm: new Date(Date.now() + (contato ? c.validadeDias : c.ativacaoDias) * MS_DIA).toISOString(),
    avisos: [], ultimoAvisoPreco: null, ultimoAvisoEm: null,
    origem: { ipHash: hashIp(ip), utm: String(body?.origem || '').slice(0, 40) || null },
  };
  E().pedidos.push(pedido);
  gravar();
  console.log('[AVISOS] Pedido ' + pedido.id + ' (' + pedido.loja + ' ' + pedido.produto + ', alvo ' + (pedido.precoAlvo ?? '—') + ') — ' + pedido.status + '.');

  if (contato) {
    enfileirarEnvio(contato.jid, 'Pronto! Também vou te avisar quando o preço de *' + encurtar(pedido.titulo, 80) + '* cair'
      + (pedido.precoAlvo ? ' (seu preço: ' + brl(pedido.precoAlvo) + ')' : '') + '. 🔔\n\nPara parar os avisos, responda SAIR.', { resposta: true });
  }

  return respostaAtivacao(pedido, contato);
}

function lerAlvo(body) {
  const v = body?.precoAlvo === '' || body?.precoAlvo == null ? null : Number(String(body.precoAlvo).replace(/\./g, '').replace(',', '.'));
  return v != null && v > 0 ? arred(v) : null;
}

function respostaAtivacao(pedido, contato) {
  const c = E().config;
  return {
    ok: true, id: pedido.id, codigo: pedido.codigo, status: pedido.status,
    porNome: !!pedido.porNome,
    jaAtivo: !!contato,
    ativacao: contato ? null : {
      disponivel: !!numeroDosAvisos(),
      numero: numeroDosAvisos(),
      numeroFormatado: numeroDosAvisos() ? formatarTelefone(numeroDosAvisos()) : null,
      link: linkAtivacao(pedido.codigo),
      expiraDias: c.ativacaoDias,
    },
  };
}

function criarPedidoPorNome({ nome, telefone, produtoTexto, url, body, ip, abertos }) {
  const c = E().config;
  const chave = produtoTexto.toLowerCase();
  if (abertos.some(p => p.porNome && String(p.titulo || '').toLowerCase() === chave)) {
    return { ok: false, erro: 'Você já pediu aviso desse produto.' };
  }
  const contato = contatoPorTelefone(telefone);
  const agora = new Date().toISOString();
  const pedido = {
    id: 'AV' + (++E().seq),
    codigo: novoCodigo(), nome, telefone,
    produto: null, loja: null, porNome: true,
    titulo: produtoTexto, linkInformado: url || null,
    precoInicial: null, precoAlvo: lerAlvo(body),
    status: contato ? 'ativo' : 'aguardando',
    jid: contato ? contato.jid : null,
    criadoEm: agora, ativadoEm: contato ? agora : null,
    expiraEm: new Date(Date.now() + (contato ? c.validadeDias : c.ativacaoDias) * MS_DIA).toISOString(),
    avisos: [], ultimoAvisoPreco: null, ultimoAvisoEm: null,
    origem: { ipHash: hashIp(ip), utm: String(body?.origem || '').slice(0, 40) || null },
  };
  E().pedidos.push(pedido);
  gravar();
  console.log('[AVISOS] Pedido por nome ' + pedido.id + ' ("' + encurtar(produtoTexto, 60) + '"' + (url ? ', link não lido' : '') + ') — ' + pedido.status + '.');
  if (contato) {
    enfileirarEnvio(contato.jid, 'Anotei: *' + encurtar(produtoTexto, 80) + '*' + (pedido.precoAlvo ? ' (seu preço: ' + brl(pedido.precoAlvo) + ')' : '')
      + '. Vou procurar o produto e te aviso por aqui quando aparecer uma boa oferta. 🔔\n\nPara parar os avisos, responda SAIR.', { resposta: true });
  }
  return respostaAtivacao(pedido, contato);
}

// Painel: liga um pedido feito pelo nome (ou com link não lido) a um link de
// produto. A partir daí ele é monitorado como qualquer outro.
export async function vincularLinkPedido(id, url) {
  const p = E().pedidos.find(x => x.id === id);
  if (!p) return { ok: false, erro: 'pedido não encontrado' };
  let r;
  try { r = await resolverLink(url); } catch (e) { return { ok: false, erro: 'falha ao ler o link: ' + e.message }; }
  if (r.erro) return { ok: false, erro: r.erro };
  const prod = guardarProduto(r.item, r.leitura);
  p.produto = r.item.asin; p.loja = r.item.loja;
  if (!p.textoOriginal) p.textoOriginal = p.titulo;
  p.titulo = String(r.leitura?.titulo || r.item.nome || p.titulo).slice(0, 200);
  p.precoInicial = Number(r.leitura?.preco) > 0 ? arred(r.leitura.preco) : null;
  if (p.precoAlvo && p.precoInicial && p.precoAlvo >= p.precoInicial) p.precoAlvo = null;
  p.porNome = false; p.vinculadoEm = new Date().toISOString();
  gravar();
  console.log('[AVISOS] Pedido ' + id + ' vinculado a ' + p.loja + ' ' + p.produto + '.');
  return { ok: true, titulo: p.titulo, loja: p.loja, preco: prod.ult?.preco ?? null };
}

function encurtar(s, n) { s = String(s || ''); return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s; }

// ── Mensagens recebidas no número dos avisos ────────────────────────────────
// Chamado do messages.upsert de TODA conta (principal e extras). Só age quando
// a conta é a configurada para os avisos e a conversa é privada.
// Última vez que a pessoa teve relação de verdade com os alertas de preço
// (pedido criado/ativado, aviso enviado, pergunta de compra, alerta em criação).
// Conversa solta não conta. Usado pela inclusão do CDV (inclusao-cdv.js), que
// divide o tico-02 com os avisos: depois de entrar nos grupos, o "obrigada" da
// pessoa é do CDV, a não ser que o contato mais recente dela seja um alerta.
export function ultimaRelacaoAvisos(jids = [], telefone = '') {
  try {
    const js = new Set((jids || []).map(String).filter(Boolean));
    for (const j of js) if (pendenteDe(j)) return Date.now();
    const vs = new Set([...(jids || []).map(digitosDeJid), telefone].filter(Boolean).flatMap(n => [...variantesTelefone(n)]));
    let ult = 0;
    for (const p of E().pedidos) {
      if (!(js.has(p.jid) || [...variantesTelefone(p.telefone)].some(v => vs.has(v)))) continue;
      for (const t of [p.criadoEm, p.ativadoEm, p.ultimoAvisoEm, p.perguntaCompra && p.perguntaCompra.em]) {
        const ms = Date.parse(t || '');
        if (ms > ult) ult = ms;
      }
    }
    return ult;
  } catch (e) { return 0; }
}

// ctx (21/11/2026, vindo da inclusao-cdv.js no tico-02):
//   membroCdv {nome} = a pessoa está no cadastro do Clube do Viajante — não
//     recebe a boas-vindas com os grupos do Tica Promos;
//   pedirLink = escolheu "alerta de preço" no menu do CDV: o Tico pede o link.
export function observarMensagemAvisos(apelido, msg, ctx = {}) {
  try {
    const c = E().config;
    if (!apelido || (apelido !== c.conta && !poolContas().includes(apelido))) return;
    const k = msg?.key;
    if (!k || k.fromMe || !msg.message) return;
    const jid = String(k.remoteJid || '');
    if (!jid || jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) return;
    const ts = Number(msg.messageTimestamp?.low ?? msg.messageTimestamp ?? 0) * 1000;
    if (ts && Date.now() - ts > 6 * MS_H) return;   // histórico antigo sincronizado na conexão
    const texto = textoDaMensagem(msg);
    if (!texto) return;
    rastrear(jid, 'recebida', texto);
    registrarMensagem(jid, 'cliente', texto);
    // Atendimento humano em andamento: a resposta é do operador pelo painel.
    // SAIR / SAIR n continuam valendo; o resto não recebe resposta automática.
    const humano = atendimentoAtivo(jid);
    if (humano) estenderAtendimento(jid);

    const numeros = [jid, k.remoteJidAlt, k.senderPn].map(digitosDeJid).filter(Boolean);
    // Quem escreveu para este número passa a ser dele (a resposta sai daqui).
    definirDono(jid, numeros, apelido);
    // Mesma pessoa por outra identidade (LID × telefone): liga e traz o alerta em criação.
    vincularPessoa(jid, numeros);
    if (!_criacaoPendente.has(jid)) {
      for (const j of jidsDaPessoa(jid, numeros)) {
        if (j !== jid && _criacaoPendente.has(j)) { const pp = _criacaoPendente.get(j); _criacaoPendente.delete(j); _criacaoPendente.set(jid, pp); break; }
      }
    }

    if (humano && !RE_SAIR.test(texto) && !RE_SAIR_UM.test(texto) && !RE_ATIVAR.test(texto)) {
      rastrear(jid, 'atendimento-humano', 'sem resposta automática');
      return;
    }
    if (RE_CANCELAR.test(texto) && _criacaoPendente.has(jid)) {
      tratarConversa(jid, numeros, texto, msg.pushName, null, ctx).catch(e => console.warn('[AVISOS] Conversa: ' + e.message));
      return;
    }
    if (RE_SAIR.test(texto)) { tratarSair(jid, numeros); return; }
    const mSairUm = RE_SAIR_UM.exec(texto);
    if (mSairUm) { tratarSairUm(jid, numeros, Number(mSairUm[1])); return; }

    const mCod = RE_ATIVAR.exec(texto);
    const contatoExistente = contatoPorJid(jid) || numeros.map(contatoPorTelefone).find(Boolean) || null;
    let pedidos = [];
    if (mCod) {
      pedidos = E().pedidos.filter(p => p.codigo === mCod[1] && p.status === 'aguardando');
    }
    // Sem código (ou código errado), mas o número bate com pedidos aguardando.
    if (!pedidos.length && numeros.length) {
      const vs = new Set(numeros.flatMap(n => [...variantesTelefone(n)]));
      pedidos = E().pedidos.filter(p => p.status === 'aguardando' && [...variantesTelefone(p.telefone)].some(v => vs.has(v)));
    }
    if (!pedidos.length) {
      if (mCod && !contatoExistente) {
        responder(jid, 'Oi! Não encontrei o pedido ' + mCod[1] + '. Ele pode ter expirado. Faça um novo pedido em ' + SITE_ALERTAS + ' 🙂');
        return;
      }
      // Sem ativação pendente: comandos da conversa (lista, criar por link, ajuda).
      tratarConversa(jid, numeros, texto, msg.pushName, contatoExistente, ctx)
        .catch(e => console.warn('[AVISOS] Conversa: ' + e.message));
      return;
    }

    const contato = registrarContato(jid, numeros, pedidos[0].nome);
    // Junta outros pedidos aguardando do mesmo telefone informado.
    const telefones = new Set(pedidos.flatMap(p => [...variantesTelefone(p.telefone)]));
    for (const p of E().pedidos) {
      if (p.status === 'aguardando' && [...variantesTelefone(p.telefone)].some(v => telefones.has(v)) && !pedidos.includes(p)) pedidos.push(p);
    }
    for (const n of telefones) if (!contato.numeros.includes(n)) contato.numeros.push(n);
    const agora = new Date().toISOString();
    for (const p of pedidos) {
      p.status = 'ativo'; p.jid = jid; p.ativadoEm = agora;
      p.expiraEm = new Date(Date.now() + c.validadeDias * MS_DIA).toISOString();
    }
    gravar();
    console.log('[AVISOS] Ativado(s) ' + pedidos.map(p => p.id).join(', ') + ' por ' + mascarar(numeros[0] || jid) + '.');

    const lista = pedidos.map(p => '• ' + encurtar(p.titulo, 70) + (p.precoAlvo ? ' — seu preço: ' + brl(p.precoAlvo) : '')).join('\n');
    responder(jid, 'Pronto! 🔔 Vou te avisar por aqui quando o preço cair:\n\n' + lista
      + '\n\nSalve este número como *Tico — Tica Promos* para não perder nenhum aviso.'
      + '\n\nPor aqui você pode:\n• mandar *MEUS ALERTAS* para ver sua lista;\n• colar o link de outro produto para criar um alerta;\n• responder *SAIR* para parar todos.');
    gruposDepoisDoAlerta(jid, numeros);
  } catch (e) { console.warn('[AVISOS] Mensagem recebida: ' + e.message); }
}

function tratarSair(jid, numeros) {
  const tinhaPendente = _criacaoPendente.delete(jid);
  const c = contatoPorJid(jid) || numeros.map(contatoPorTelefone).find(Boolean) || null;
  const vs = new Set(numeros.flatMap(n => [...variantesTelefone(n)]));
  const alvo = E().pedidos.filter(p => !ehFinal(p.status)
    && (p.jid === jid || [...variantesTelefone(p.telefone)].some(v => vs.has(v))));
  if (!c && !alvo.length) {
    if (tinhaPendente) responder(jid, 'Tudo bem, deixei esse alerta de lado. Quando quiser, é só colar aqui o link de um produto. 🙂', true);
    return;
  }
  const agora = new Date().toISOString();
  for (const p of alvo) { p.status = 'cancelado'; p.canceladoEm = agora; p.motivoFim = 'cliente mandou SAIR'; }
  if (c) c.saiuEm = agora;
  // Tira a mensagem da fila: quem saiu não recebe mais nada pendente.
  for (let i = _filaEnvio.length - 1; i >= 0; i--) if (_filaEnvio[i].jid === jid && !_filaEnvio[i].resposta) _filaEnvio.splice(i, 1);
  gravar();
  console.log('[AVISOS] SAIR de ' + mascarar(numeros[0] || jid) + ' — ' + alvo.length + ' pedido(s) cancelado(s).');
  responder(jid, 'Feito, todos os seus alertas de preço foram cancelados. Quando quiser voltar, é só colar aqui o link de um produto ou pedir em ' + SITE_ALERTAS + ' 👋', true);
}

// ── Conversa com o Tico (sem IA: comandos fixos) ────────────────────────────
// MEUS ALERTAS → lista numerada; SAIR n → para só aquele; link de produto →
// cria alerta (o Tico pergunta o preço); qualquer outra coisa → ajuda.
// Gravado no estado (E().criacao) a cada mudança: deploy ou troca de Tico no
// meio da pergunta do preço não perdem o alerta (23/11/2026).
class MapCriacao extends Map {
  set(k, v) { super.set(k, v); this._gravar(); return this; }
  delete(k) { const r = super.delete(k); if (r) this._gravar(); return r; }
  hidratar(obj) {
    super.clear();
    for (const [k, v] of Object.entries(obj || {})) if (v && Date.now() - Number(v.em || 0) < 30 * 60000) super.set(k, v);
  }
  _gravar() {
    if (!_estado) return;
    const o = {};
    for (const [k, v] of this) if (Date.now() - Number(v.em || 0) < 30 * 60000) o[k] = v;
    _estado.criacao = o;
    gravar();
  }
}
const _criacaoPendente = new MapCriacao();   // jid → { item, leitura, sugestao, em }
const _respostasPorJid = new Map();   // jid → [ts] (trava contra laço com outro robô)
const _ajudaPorJid = new Map();       // jid → ts da última ajuda a quem não é cliente

// Trava contra laço (outro robô respondendo o Tico): 40 respostas/h por
// conversa. Ao bater, avisa UMA vez em vez de sumir em silêncio.
const _avisoTravaPorJid = new Map();
function podeConversar(jid) {
  const agora = Date.now();
  const v = (_respostasPorJid.get(jid) || []).filter(t => agora - t < MS_H);
  if (v.length >= 40) {
    _respostasPorJid.set(jid, v);
    rastrear(jid, 'trava', 'limite de 40 respostas/h');
    if (agora - (_avisoTravaPorJid.get(jid) || 0) > MS_H) {
      _avisoTravaPorJid.set(jid, agora);
      enfileirarEnvio(jid, 'Recebi muitas mensagens seguidas 😅 Vou dar uma pausa de alguns minutos e já volto a responder.', { resposta: true });
    }
    return false;
  }
  v.push(agora); _respostasPorJid.set(jid, v);
  if (_respostasPorJid.size > 3000) _respostasPorJid.delete(_respostasPorJid.keys().next().value);
  return true;
}
function falar(jid, texto) { if (podeConversar(jid)) { anotarConversa(jid, 'tico', texto); rastrear(jid, 'resposta', texto); enfileirarEnvio(jid, texto, { resposta: true }); } }

// ── Rastro das conversas (diagnóstico no painel) ────────────────────────────
// Últimos 300 eventos em memória: mensagem recebida, caminho tomado, resposta,
// trava, falha de envio. GET /avisos-preco/conversas (só raiz).
const _rastro = [];
function rastrear(jid, tipo, detalhe) {
  _rastro.push({ em: new Date().toISOString(), jid, tipo, detalhe: String(detalhe == null ? '' : detalhe).replace(/\s+/g, ' ').slice(0, 240) });
  if (_rastro.length > 300) _rastro.splice(0, _rastro.length - 300);
}
// Conversa de um pedido para o painel: mensagens trocadas com a pessoa (todos
// os números/jids dela) + os avisos registrados no pedido.
// ── Atendimento humano pelo painel (06/11/2026) ──
// O operador responde o cliente pela conversa do pedido; enquanto o atendimento
// está aberto (2 h desde a última mensagem de qualquer lado, ou até devolver
// ao Tico), o número não responde sozinho essa pessoa.
const ATENDIMENTO_MS = 2 * MS_H;
function atendimentoAtivo(jid) {
  const ate = E().atendimentos[jid];
  if (!ate) return false;
  if (Date.parse(ate) > Date.now()) return true;
  delete E().atendimentos[jid]; gravar();
  return false;
}
function estenderAtendimento(jid) { E().atendimentos[jid] = new Date(Date.now() + ATENDIMENTO_MS).toISOString(); gravar(); }

export function enviarMensagemOperador(id, textoBruto) {
  const p = E().pedidos.find(x => x.id === id);
  if (!p) return { ok: false, erro: 'pedido não encontrado' };
  if (!p.jid) return { ok: false, erro: 'o cliente ainda não falou com o número dos avisos (pedido não ativado)' };
  const texto = String(textoBruto || '').trim().slice(0, 2000);
  if (!texto) return { ok: false, erro: 'mensagem vazia' };
  const c = E().config;
  if (!contaParaEnvio({ jid: p.jid, resposta: true })) return { ok: false, erro: 'o número do Tico desta conversa (' + ((donoDe(p.jid) || {}).conta || c.conta || 'nenhum') + ') está desconectado' };
  estenderAtendimento(p.jid);
  _criacaoPendente.delete(p.jid);
  anotarConversa(p.jid, 'tico', texto);
  rastrear(p.jid, 'operador', texto);
  enfileirarEnvio(p.jid, texto, { resposta: true, de: 'operador' });
  return { ok: true, atendimentoAte: E().atendimentos[p.jid] };
}
export function encerrarAtendimento(id) {
  const p = E().pedidos.find(x => x.id === id);
  if (!p) return { ok: false, erro: 'pedido não encontrado' };
  if (p.jid && E().atendimentos[p.jid]) { delete E().atendimentos[p.jid]; gravar(); }
  return { ok: true };
}

export function mensagensDoPedido(id) {
  const p = E().pedidos.find(x => x.id === id);
  if (!p) return { ok: false, erro: 'pedido não encontrado' };
  const vs = variantesTelefone(normalizarTelefone(p.telefone) || p.telefone || '');
  const jids = new Set([p.jid].filter(Boolean));
  for (const c of E().contatos) {
    if (c.jid === p.jid || (c.numeros || []).some(n => vs.has(n))) jids.add(c.jid);
  }
  for (const v of vs) jids.add(v + '@s.whatsapp.net');
  const mensagens = E().mensagens.filter(m => jids.has(m.jid))
    .map(m => ({ de: m.de, em: m.em, texto: m.t, aviso: !!m.aviso, pedido: m.pedido || null, imagem: !!m.imagem, manual: !!m.manual, falhou: m.falhou || null }));
  const ate = p.jid && atendimentoAtivo(p.jid) ? E().atendimentos[p.jid] : null;
  return { ok: true, pedido: { id: p.id, codigo: p.codigo, titulo: p.titulo, nome: p.nome, ativo: !!p.jid },
           atendimentoAte: ate, contaConectada: E().config.conta ? !!_deps.contaConectada?.(E().config.conta) : false,
           avisos: (p.avisos || []).slice(), mensagens, historicoDesde: E().mensagens.length ? E().mensagens[0].em : null };
}

export function rastroConversas({ tel = '', n = 80 } = {}) {
  const vs = tel ? variantesTelefone(normalizarTelefone(tel) || String(tel).replace(/\D+/g, '')) : null;
  const jidsDoTel = new Set();
  if (vs && vs.size) {
    for (const c of E().contatos) if ((c.numeros || []).some(x => vs.has(x))) jidsDoTel.add(c.jid);
    for (const v of vs) jidsDoTel.add(v + '@s.whatsapp.net');
  }
  const ev = _rastro.filter(e => !vs || jidsDoTel.has(e.jid) || [...(vs || [])].some(v => String(e.jid).startsWith(v)));
  return {
    ok: true, conta: E().config.conta || null, contaConectada: E().config.conta ? !!_deps.contaConectada?.(E().config.conta) : false,
    filaEnvio: _filaEnvio.length, iaLigada: !!_deps.ia,
    eventos: ev.slice(-Math.min(300, Math.max(1, Number(n) || 80))),
  };
}

// Alertas em aberto de uma pessoa, na ordem em que foram criados (a numeração
// do MEUS ALERTAS e do SAIR n é esta).
function pedidosAbertosDe(jid, numeros, contato) {
  const vs = new Set([...(numeros || []), ...((contato && contato.numeros) || [])].flatMap(n => [...variantesTelefone(n)]));
  return E().pedidos
    .filter(p => !ehFinal(p.status) && ((jid && p.jid === jid) || (contato?.jid && p.jid === contato.jid) || (Array.isArray(contato?.jids) && contato.jids.includes(p.jid)) || [...variantesTelefone(p.telefone)].some(v => vs.has(v))))
    .sort((a, b) => String(a.criadoEm).localeCompare(String(b.criadoEm)));
}

function linhaDoPedido(p, i) {
  const prod = E().produtos[p.produto] || {};
  const mo = prod.asin ? melhorOferta(prod) : null;
  const atual = mo?.preco ?? prod.ult?.preco;
  const l = [(i + 1) + '. *' + encurtar(p.titulo, 70) + '*' + (p.loja ? ' (' + p.loja + ')' : '')];
  if (p.status === 'aguardando') l.push('⏳ Aguardando ativação');
  if (p.pausado) l.push('⏸️ Pausado');
  if (p.porNome) l.push('🔎 Ainda estamos procurando o produto');
  if (atual) l.push('💰 Hoje: ' + brl(atual) + (mo?.precoCartao && mo.precoCartao - atual >= 0.01 ? ' no Pix (' + brl(mo.precoCartao) + ' no cartão)' : '') + (mo && mo.prod.loja !== p.loja ? ' ' + comLoja('em', mo.prod.loja) : '') + (mo?.cupom ? ' com o cupom ' + nomeDoCupom(mo.cupom) : ''));
  if (p.precoAlvo) {
    if (atual && atual <= p.precoAlvo) l.push('🎯 Seu preço: ' + brl(p.precoAlvo) + ' ✅ chegou!');
    else l.push('🎯 Seu preço: ' + brl(p.precoAlvo) + (atual ? ' (faltam ' + brl(atual - p.precoAlvo) + ')' : ''));
  } else if (!p.porNome) l.push('🎯 Te aviso em qualquer queda de ' + E().config.quedaSemAlvoPct + '% ou mais');
  return l.join('\n');
}

function textoBoasVindas(temAlertas) {
  return 'Oi! 👋 Sou o Tico e tô aqui para te avisar quando seu produto cai de preço.\n\n'
    + 'É só colar aqui o link dele (Amazon, Mercado Livre ou Shopee) e me dizer quanto você quer pagar.'
    + (temAlertas ? '\n\nPara ver os alertas que você já tem, mande *MEUS ALERTAS*.' : '');
}

// Boas-vindas e grupos (21/11/2026, pedido do Davi). Quem não é cliente e
// escreve pela 1ª vez sem link: o Tico se apresenta e pede o link (sem busca
// por nome — o link dá à pessoa a noção certa do preço). Os grupos do Tica
// Promos vão DEPOIS que o alerta fica pronto, numa mensagem à parte, 1×/15 dias,
// um link por nicho pelo distribuidor (nunca convite fixo). Aluno do Clube do
// Viajante também recebe (22/11/2026); só a boas-vindas é pulada para ele.
const GRUPOS_BOAS_VINDAS = [
  ['🛒', 'Ofertas gerais', 'geral'],
  ['🎟️', 'Só cupons', 'cupons'],
  ['🍻', 'Bebidas', 'bebidas'],
  ['☕', 'Cafés', 'cafe'],
  ['👶', 'Bebê e Kids', 'babykids'],
  ['🔧', 'Ferramentas', 'ferramentas'],
];
const BOAS_VINDAS_MS = 30 * MS_DIA;
const GRUPOS_POS_ALERTA_MS = 15 * MS_DIA;   // grupos após o alerta: 1×/15 dias (22/11/2026)
const MEMBRO_CDV_MS = 24 * MS_H;
const _membroCdvJid = new Map();   // jid → ts (visto com ctx.membroCdv)
function textoBoasVindasTico() {
  return 'Oi! 👋 Eu sou o Tico, seu monitor de preços.\n\n'
    + 'Me manda o link do produto que você quer acompanhar (Amazon, Mercado Livre ou Shopee) que eu fico de olho no preço pra você. 🔎';
}
function textoGruposTica() {
  return 'Enquanto eu fico de olho no seu produto, entre também nos nossos grupos de promoções — todo dia tem oferta boa por lá:\n\n'
    + GRUPOS_BOAS_VINDAS.map(([ic, nome, slug]) => ic + ' *' + nome + '*: https://ir.ticapromos.com.br/' + slug + '?o=tico').join('\n');
}
function textoPedirLink(nome) {
  const pn = String(nome || '').trim().split(/\s+/)[0] || '';
  return 'Combinado' + (pn ? ', ' + pn.charAt(0).toUpperCase() + pn.slice(1).toLowerCase() : '') + '! 🔔 Me manda o link do produto (Amazon, Mercado Livre ou Shopee) e me diz quanto você quer pagar, que eu fico de olho no preço pra você.';
}
function chavesBoasVindas(jid, numeros) {
  return [jid, ...(numeros || []).map(n => 't:' + String(n).slice(-8))].filter(Boolean);
}
function marcaDevida(campo, jid, numeros, janela = BOAS_VINDAS_MS) {
  const m = E()[campo];
  return !chavesBoasVindas(jid, numeros).some(k => Date.now() - (m[k] || 0) < janela);
}
function marcar(campo, jid, numeros) {
  const m = E()[campo];
  for (const k of chavesBoasVindas(jid, numeros)) m[k] = Date.now();
  for (const [k, em] of Object.entries(m)) if (Date.now() - em > BOAS_VINDAS_MS) delete m[k];
  gravar();
}
function ehMembroCdv(jid) {
  const t = _membroCdvJid.get(jid);
  return !!t && Date.now() - t < MEMBRO_CDV_MS;
}
// Depois de o alerta ficar pronto (pela conversa ou ativado pelo site).
// Marca própria (22/11/2026): a 'boasVindasGrupos' era gravada pela boas-vindas
// antiga (que já levava os grupos) e travava por 30 dias a mensagem pós-alerta
// de quem falou com o Tico no dia 21/11. O motivo de não enviar vai ao rastro
// (GET /avisos-preco/conversas) para o diagnóstico não depender de palpite.
// Vai para todo mundo que termina um alerta, aluno do Clube do Viajante ou não
// (pedido do Davi em 22/11/2026), no máximo 1× a cada 15 dias por pessoa.
function gruposDepoisDoAlerta(jid, numeros) {
  if (!marcaDevida('gruposPosAlerta', jid, numeros, GRUPOS_POS_ALERTA_MS)) { rastrear(jid, 'grupos-tica', 'não enviado: já recebeu nos últimos 15 dias'); return; }
  marcar('gruposPosAlerta', jid, numeros);
  rastrear(jid, 'grupos-tica', 'enviado após o alerta');
  falar(jid, textoGruposTica());
}

function textoAjuda(temAlertas) {
  return 'Oi! Eu sou o Tico, do Tica Promos 🐦\n\n'
    + 'Por aqui eu entendo só estes pedidos:\n'
    + '• *cole o link* de um produto (Amazon, Mercado Livre ou Shopee) para criar um alerta de preço;\n'
    + (temAlertas ? '• *MEUS ALERTAS* para ver sua lista numerada;\n• *COMPREI* + o número do alerta quando você comprar (ex.: *COMPREI 1*);\n• *SAIR* + o número do alerta para parar só aquele (ex.: *SAIR 1* para o primeiro da lista);\n• *SAIR* sozinho para parar todos.\n' : '')
    + '\nVocê também pode criar e ver seus alertas em ' + SITE_ALERTAS + '\n'
    + 'Não consigo responder outras perguntas por aqui.';
}

function textoLista(abertos) {
  if (!abertos.length) {
    return 'Você não tem nenhum alerta de preço ativo agora.\n\nQuer criar um? É só colar aqui o link do produto (Amazon, Mercado Livre ou Shopee) ou usar ' + SITE_ALERTAS;
  }
  return '🔔 *Seus alertas de preço*\n\n' + abertos.map(linhaDoPedido).join('\n\n')
    + '\n\n———\n\n'
    + 'Comprou algum? Responda *COMPREI* + o número dele (ex.: *COMPREI 1*).\n\n'
    + 'Para parar um alerta, responda *SAIR* + o número dele (ex.: *SAIR 1*). *SAIR* sozinho para todos.\n\n'
    + 'Para criar outro, é só colar aqui o link do produto.\n\n'
    + '📈 O histórico de preço de cada um fica em ' + SITE_ALERTAS;
}

function lerValor(t) {
  let s = String(t || '').trim().replace(/^r\$\s*/i, '').replace(/\s*(reais|conto|pila)\s*$/i, '');
  if (!/^\d[\d.,]*$/.test(s)) return null;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  else if (/\.\d{3}$/.test(s)) s = s.replace(/\./g, '');
  const n = Number(s);
  return n > 0 ? arred(n) : null;
}

async function tratarConversa(jid, numeros, texto, pushName, contato, ctx = {}) {
  anotarConversa(jid, 'cliente', texto);
  const abertos = pedidosAbertosDe(jid, numeros, contato);

  // CANCELAR desiste do alerta em criação (sem tocar nos que já existem).
  if (RE_CANCELAR.test(texto) && pendenteDe(jid)) {
    _criacaoPendente.delete(jid);
    falar(jid, 'Tudo bem, deixei esse alerta de lado. Quando quiser, é só colar o link de outro produto aqui. 🙂');
    return;
  }
  const ehCliente = !!contato || abertos.length > 0;
  const membroCdv = ctx && ctx.membroCdv ? ctx.membroCdv : null;
  if (membroCdv) {
    _membroCdvJid.set(jid, Date.now());
    if (_membroCdvJid.size > 3000) _membroCdvJid.delete(_membroCdvJid.keys().next().value);
  }

  // Escolheu "alerta de preço" no menu do Clube do Viajante: pede o link.
  if (ctx && ctx.pedirLink && !pendenteDe(jid) && !RE_URL.test(texto)) {
    rastrear(jid, 'menu-cdv', 'pediu alerta de preço');
    falar(jid, textoPedirLink(membroCdv && membroCdv.nome));
    return;
  }
  // Primeiro contato de quem não é cliente (nem do Tico, nem do CDV): o Tico se
  // apresenta e pede o link, 1×/30 dias. Quem já chega com link segue direto.
  // Os grupos vão depois que o alerta fica pronto (gruposDepoisDoAlerta).
  if (!ehCliente && !membroCdv && !pendenteDe(jid) && !RE_URL.test(texto) && marcaDevida('boasVindas', jid, numeros)) {
    marcar('boasVindas', jid, numeros);
    falar(jid, textoBoasVindasTico());
    return;
  }

  if (RE_OI.test(texto) && !pendenteDe(jid)) {
    falar(jid, textoBoasVindas(ehCliente));
    return;
  }

  if (RE_MEUS.test(texto)) {
    if (!ehCliente) { falar(jid, textoAjuda(false)); return; }
    falar(jid, textoLista(abertos));
    return;
  }

  // Resposta à pergunta de preço de um alerta que está sendo criado. O que
  // dá para ler sem dúvida (valor, %, OK, QUALQUER) vai direto; o resto passa
  // pela IA, que também pode desistir da criação ou mudar de assunto.
  const pend = pendenteDe(jid);
  if (pend && !RE_URL.test(texto)) {
    const resp = lerRespostaAlvo(texto);
    if (resp) { aplicarAlvoPendente({ jid, numeros, contato, pushName, pend, resp }); return; }
  }

  if (!pend && tratarConfirmacaoAlvo(jid, texto)) return;

  // Compra: COMPREI (n) a qualquer hora; SIM/NÃO só respondendo à pergunta.
  if (!pend && tratarCompra(jid, numeros, contato, texto, abertos)) return;

  const mUrl = RE_URL.exec(texto);
  if (mUrl) {
    const c = E().config;
    if (!c.ativo) { falar(jid, 'Os alertas de preço estão pausados no momento. Tente de novo mais tarde.'); return; }
    if (abertos.length >= c.limitePorCliente) {
      falar(jid, 'Você já acompanha ' + abertos.length + ' produtos, o máximo por pessoa.\n\n' + textoLista(abertos));
      return;
    }
    if (!limitarIp('wa:' + jid, 'previa-wa', 10, MS_H)) { falar(jid, 'Muitos links seguidos. Espere alguns minutos e tente de novo.'); return; }
    rastrear(jid, 'link', mUrl[0]);
    // Mercado Livre pode levar até ~20 s (página lida pela extensão): avisa que está olhando.
    const espera = setTimeout(() => falar(jid, 'Só um instante, estou olhando esse produto 🔎'), 4000);
    let r;
    try { r = await resolverLink(mUrl[0].replace(/[).,!?]+$/, '')); }
    catch (e) { rastrear(jid, 'erro', 'leitura do link: ' + e.message); r = { erro: 'Não consegui ler esse link agora. Tente de novo em instantes.' }; }
    finally { clearTimeout(espera); }
    if (r.erro) rastrear(jid, 'link-erro', r.erro);
    if (r.erro) { falar(jid, r.erro + '\n\nSe preferir, faça o pedido em ' + SITE_ALERTAS); return; }
    if (abertos.some(p => p.produto === r.item.asin)) {
      const ja = abertos.find(p => p.produto === r.item.asin);
      falar(jid, 'Esse link é do mesmo produto que você já acompanha: *' + encurtar(ja?.titulo || r.leitura?.titulo || 'produto', 80) + '*.'
        + (r.item.loja === 'Amazon' ? '\n\nNa Amazon, vendedores diferentes ficam no mesmo anúncio, e eu já confiro o preço dele.' : '')
        + ' Também procuro esse produto em outras lojas e te aviso pelo menor preço.\n\nMande *MEUS ALERTAS* para ver sua lista.');
      return;
    }
    const preco = Number(r.leitura?.preco) > 0 ? arred(r.leitura.preco) : null;
    const titulo = String(r.leitura?.titulo || r.item.nome || '').slice(0, 200);
    if (preco) await garantirHistoricoKeepa(r.item);
    const sug = preco ? sugestaoDePreco(preco, historicoParaSugestao(r.item.asin)) : null;
    _criacaoPendente.set(jid, { item: r.item, leitura: r.leitura, sugestao: sug, titulo, em: Date.now() });
    if (_criacaoPendente.size > 2000) _criacaoPendente.delete(_criacaoPendente.keys().next().value);
    falar(jid, textoPerguntaAlvo(r.item, titulo, preco, sug));
    return;
  }

  // Fora dos comandos: a IA entende o pedido e o código executa.
  if (await conversarComIa({ jid, numeros, contato, pushName, texto, abertos, ehCliente, membroCdv })) return;

  // Sem IA (falhou ou desligada): pergunta pendente ganha uma nova chance e
  // depois é largada — ninguém fica preso nela.
  const pend2 = pendenteDe(jid);
  if (pend2) {
    pend2.erros = (pend2.erros || 0) + 1;
    if (pend2.erros >= 2) {
      _criacaoPendente.delete(jid);
      falar(jid, 'Deixei esse alerta de lado por enquanto.\n\n' + textoAjuda(ehCliente).replace(/^Oi! /, ''));
      return;
    }
    falar(jid, textoNaoEntendiAlvo(pend2) + '\n\nSe mudou de ideia, mande *CANCELAR*.');
    return;
  }
  // Ajuda: cliente sempre (com trava de laço); quem nunca pediu, no máximo 1x/dia
  // — o número também dispara em grupos e recebe conversa que não é para o Tico.
  if (!ehCliente) {
    const ult = _ajudaPorJid.get(jid) || 0;
    if (Date.now() - ult < MS_DIA) return;
    _ajudaPorJid.set(jid, Date.now());
    if (_ajudaPorJid.size > 5000) _ajudaPorJid.delete(_ajudaPorJid.keys().next().value);
  }
  falar(jid, textoAjuda(ehCliente));
}

// ── Pergunta de preço pendente ──────────────────────────────────────────────
function pendenteDe(jid) {
  const p = _criacaoPendente.get(jid);
  if (p && Date.now() - p.em > 30 * 60000) { _criacaoPendente.delete(jid); return null; }
  return p || null;
}

// Lê sem IA: OK, QUALQUER, valor em reais ou desconto em %.
function lerRespostaAlvo(texto) {
  if (RE_OK.test(texto)) return { tipo: 'ok' };
  if (RE_SEM_ALVO.test(texto)) return { tipo: 'qualquer' };
  const mPct = RE_PCT.exec(texto);
  if (mPct) return { tipo: 'pct', valor: Number(mPct[1].replace(',', '.')) };
  const v = lerValor(texto);
  if (v != null) return { tipo: 'valor', valor: v };
  return null;
}

function textoNaoEntendiAlvo(pend) {
  const atual = Number(pend.leitura?.preco) > 0 ? Number(pend.leitura.preco) : null;
  const exemplo = atual ? String(Math.floor(atual * 0.85)) : '150';
  return 'Para criar o alerta de *' + encurtar(pend.titulo || pend.item?.nome || 'produto', 60) + '*, responda com o valor que você quer pagar (ex.: ' + exemplo + ')'
    + (atual ? ', o desconto em % (ex.: 15%)' : '')
    + (pend.sugestao ? ', *OK* para ' + brl(pend.sugestao.valor) : '')
    + ' ou *QUALQUER* para ser avisado de qualquer queda boa.';
}

// Valida e cria. Devolve true se criou.
function aplicarAlvoPendente({ jid, numeros, contato, pushName, pend, resp }) {
  const atual = Number(pend.leitura?.preco) > 0 ? Number(pend.leitura.preco) : null;
  const exemplo = atual ? String(Math.floor(atual * 0.85)) : '150';
  let alvo = null;
  if (resp.tipo === 'ok') {
    if (!pend.sugestao) { falar(jid, textoNaoEntendiAlvo(pend)); return false; }
    alvo = pend.sugestao.valor;
  } else if (resp.tipo === 'pct') {
    if (!atual) { falar(jid, 'Como ainda não consegui ler o preço desse anúncio, mande o valor em reais (ex.: ' + exemplo + '), ou *QUALQUER* para ser avisado de qualquer queda boa.'); return false; }
    if (!(resp.valor > 0 && resp.valor < 90)) { falar(jid, 'Mande um desconto entre 1% e 89% (ex.: 15%), um valor em reais (ex.: ' + exemplo + ') ou *QUALQUER*.'); return false; }
    alvo = arred(Math.floor(atual * (1 - resp.valor / 100) * 100) / 100);
  } else if (resp.tipo === 'valor') {
    alvo = arred(resp.valor);
    if (!(alvo > 0)) { falar(jid, textoNaoEntendiAlvo(pend)); return false; }
    if (atual && alvo >= atual) {
      falar(jid, 'Esse valor já é igual ou maior que o preço de agora (' + brl(atual) + '). Mande um valor abaixo disso, ou *QUALQUER* para ser avisado de qualquer queda boa.');
      return false;
    }
  }
  _criacaoPendente.delete(jid);
  const r = criarPedidoDaConversa({ jid, numeros, contato, pushName, item: pend.item, leitura: pend.leitura, alvo });
  falar(jid, r.texto);
  gruposDepoisDoAlerta(jid, numeros);
  return true;
}

// ── IA: entende a mensagem livre, o código executa ──────────────────────────
// A IA nunca inventa preço nem produto: ela devolve uma intenção (e, quando é
// conversa, uma resposta curta); números e ações saem sempre do nosso estado.
const _historicoConversa = new Map();   // jid → [{ de: 'cliente'|'tico', t, em }]
const _iaPorJid = new Map();            // jid → [ts] (teto diário de chamadas)

function anotarConversa(jid, de, t) {
  const v = (_historicoConversa.get(jid) || []).filter(x => Date.now() - x.em < 6 * MS_H);
  v.push({ de, t: String(t || '').slice(0, 700), em: Date.now() });
  _historicoConversa.set(jid, v.slice(-10));
  if (_historicoConversa.size > 3000) _historicoConversa.delete(_historicoConversa.keys().next().value);
}

function podeChamarIa(jid) {
  const agora = Date.now();
  const v = (_iaPorJid.get(jid) || []).filter(t => agora - t < MS_DIA);
  if (v.length >= 40) { _iaPorJid.set(jid, v); return false; }
  v.push(agora); _iaPorJid.set(jid, v);
  if (_iaPorJid.size > 3000) _iaPorJid.delete(_iaPorJid.keys().next().value);
  return true;
}

const IA_SISTEMA = `Você é o Tico, o assistente de WhatsApp do Tica Promos (site de ofertas e grupos de promoções no WhatsApp). Fale em português do Brasil correto, de um jeito simpático, direto e curto (no máximo 4 linhas), como uma pessoa no WhatsApp: pode usar \"tô\" e \"pra\", mas sem gíria forçada, sem imperativo de gíria (\"cola o link\", \"diz aí\") e sem comer artigo (\"quando o produto cai\", nunca \"quando produto cai\"). Para pedir o link, diga \"é só colar aqui o link do produto\". Pode usar *negrito* do WhatsApp e no máximo 1 emoji. Jeito de se apresentar, quando precisar: \"Sou o Tico e tô aqui para te avisar quando seu produto cai de preço.\"

O que você faz por aqui: alertas de preço. A pessoa cola o link de um produto da Amazon, Mercado Livre ou Shopee, diz quanto quer pagar e você avisa quando o preço chegar lá (ou cair bem). Comandos que a pessoa pode usar: MEUS ALERTAS (lista numerada), COMPREI + número (avisa que comprou e o alerta para), SAIR + número (para um alerta), SAIR (para todos), CANCELAR (desiste do alerta que está sendo criado). Também dá para criar e ver os alertas em ticapromos.com.br/avisos.

Outras lojas: depois que o alerta é criado, você procura sozinho o MESMO produto (mesma marca, modelo e versão) nas outras lojas — Amazon e Shopee; no Mercado Livre só quando a equipe acrescenta o link — e avisa pelo menor preço entre elas, com o link da loja mais barata. A busca nem sempre encontra (anúncio diferente, modelo parecido fica de fora). Se a pessoa quiser garantir uma loja específica, ela pode colar o link de lá e criar mais um alerta.

Preço que vale: o preço à vista que a loja mostra no anúncio (com o cupom quando o próprio anúncio oferece). O alerta compara sempre o preço à vista. Quando a pessoa disser quanto quer pagar NO PARCELADO (total parcelado ou valor da parcela), use a ação "alvo_parcelado": o sistema lê o parcelamento da loja e converte para o preço à vista equivalente — nunca faça essa conta você mesmo. Na Amazon, vários vendedores ficam no mesmo anúncio: links diferentes do mesmo anúncio são o mesmo alerta.

Outros caminhos que você pode indicar: ofertas do dia em ticapromos.com.br; grupos de promoções em ir.ticapromos.com.br/geral. Você NÃO tem acesso a pedidos, entregas, trocas ou atendimento das lojas (isso é com a loja), nem lista cupons por aqui (cupons saem nos grupos e no site).

Regras:
- Nunca invente preço, desconto, produto, cupom ou prazo. Os dados que você tem estão no CONTEXTO.
- Não prometa que o preço vai cair.
- Se a pessoa quiser criar um alerta e não mandou link, peça o link do produto. Não procure, não sugira nem compare produtos pelo nome (nada de "que tal o modelo X?"): o alerta só nasce do link que a própria pessoa manda.
- Se o CONTEXTO disser que a pessoa é aluna do Clube do Viajante, trate pelo primeiro nome; para assuntos do Clube (grupos, acesso, painel), diga que é só mandar "quero entrar nos grupos do Clube do Viajante".
- Se não entender, diga com naturalidade o que você consegue fazer.

Responda SÓ com um JSON, sem texto fora dele:
{"acao": "...", "valor": null, "pct": null, "n": null, "parcelas": null, "tipo": null, "resposta": "..."}

Ações:
- "responder": só conversa; escreva a resposta em "resposta".
- "definir_alvo": a pessoa disse quanto quer pagar no alerta em criação; use "valor" (reais) ou "pct" (desconto em %).
- "aceitar_sugestao": aceitou o preço sugerido do alerta em criação.
- "qualquer_queda": quer ser avisada de qualquer queda boa (sem preço definido) no alerta em criação.
- "cancelar_criacao": desistiu do alerta em criação.
- "listar": quer ver os alertas dela.
- "parar": quer parar UM alerta; "n" = número dele na lista do CONTEXTO.
- "parar_todos": quer parar TODOS os alertas.
- "mudar_alvo": quer trocar o preço desejado de um alerta existente; "n" = número na lista, e "valor" ou "pct".
- "comprou": a pessoa conta que COMPROU o produto de um alerta (inclusive em outra loja ou na loja física); "n" = número na lista (null se não der para saber qual).
- "nao_comprou": responde que ainda NÃO comprou e quer continuar recebendo avisos; "n" = número na lista (null se não der para saber).
- "alvo_parcelado": quer que o PARCELADO chegue num valor. "valor" = o valor em reais que a pessoa disse; "tipo" = "total" (total parcelado) ou "parcela" (valor de cada parcela); "parcelas" = número de parcelas se ela disse (senão null); "n" = número do alerta na lista (null se for o alerta em criação ou se ela só tem um).
Em todas as ações, "resposta" pode ficar vazia (o sistema escreve a confirmação), exceto em "responder".`;

// ── Alvo pelo parcelado (06/11/2026) ──
// O alerta compara o preço à vista; quando a pessoa pensa no parcelado, o
// código lê a tabela de parcelamento da loja e converte para o à vista
// equivalente. Só Amazon (as outras lojas não mostram a tabela para a gente).
const _confirmacaoAlvo = new Map();   // jid → { pedidoId, valor, em }
const RE_SIM = /^\s*(sim|s|pode|pode sim|ok|okay|isso|quero|claro|bora|fechado|beleza|blz|manda|faz|pode fazer|por favor)\s*[.!]*\s*$/i;
const RE_NAO = /^\s*(n[aã]o|nao quero|deixa|deixa assim|n)\s*[.!]*\s*$/i;

async function responderAlvoParcelado({ jid, numeros, contato, pushName, pend, pedido, valor, tipo, parcelas }) {
  const item = pend ? pend.item : (E().produtos[pedido.produto] ? itemDoProduto(E().produtos[pedido.produto]) : null);
  const titulo = pend ? (pend.titulo || item?.nome || '') : pedido.titulo;
  const precoAgora = pend ? (Number(pend.leitura?.preco) || null) : (E().produtos[pedido.produto]?.ult?.preco || pedido.precoInicial || null);
  if (!item || item.loja !== 'Amazon') {
    falar(jid, 'O alerta acompanha o preço à vista. Nessa loja eu não consigo ver o parcelamento por aqui, então me diga quanto você quer pagar à vista e eu ajusto. 🙂');
    return;
  }
  const tab = await lerParcelamentoAmazon(item.asin).catch(() => null);
  const base = Number(tab?.precoPagina) || Number(precoAgora) || null;
  if (!tab || !tab.opcoes?.length || !base) {
    falar(jid, 'O alerta acompanha o preço à vista, e agora não consegui ver o parcelamento desse produto na loja. Me diga quanto você quer pagar à vista e eu ajusto o alerta. 🙂');
    return;
  }
  const maxN = Math.max(...tab.opcoes.map(o => o.n));
  const nEsc = parcelas && tab.opcoes.some(o => o.n === parcelas) ? parcelas : maxN;
  const op = tab.opcoes.find(o => o.n === nEsc);
  const total = tipo === 'parcela' ? valor * nEsc : valor;
  const fator = op.juros ? op.total / base : 1;
  const alvoVista = arred(Math.floor((total / fator) * 100) / 100);
  const l = [];
  if (op.juros) {
    l.push('Hoje, na Amazon, em *' + nEsc + 'x* o total parcelado fica *' + Math.round((fator - 1) * 100) + '% acima* do preço à vista (' + brl(base) + ' à vista vira ' + brl(op.total) + ').');
  } else {
    l.push('Hoje, na Amazon, dá para parcelar em *' + nEsc + 'x sem juros*, então o parcelado é igual ao preço à vista.');
  }
  l.push('');
  l.push('Para o parcelado em ' + nEsc + 'x ficar em ' + (tipo === 'parcela' ? '*' + brl(valor) + ' por mês* (' + brl(total) + ' no total)' : 'uns *' + brl(total) + '*')
    + ', o preço à vista precisa chegar em *' + brl(alvoVista) + '*.');
  if (base && alvoVista >= base) {
    l.push('');
    l.push('Isso já é igual ou acima do preço de agora, então pode comprar se o parcelamento te atende. 😉');
    falar(jid, l.join('\n'));
    return;
  }
  l.push('');
  l.push('_Os juros mudam conforme o cartão; a conta usa o parcelamento que a loja mostra agora._');
  if (pend) {
    falar(jid, l.join('\n'));
    aplicarAlvoPendente({ jid, numeros, contato, pushName, pend, resp: { tipo: 'valor', valor: alvoVista } });
    return;
  }
  l.push('');
  l.push('Quer que eu troque o seu alerta de *' + encurtar(titulo, 60) + '* para *' + brl(alvoVista) + '*? Responda *SIM*.');
  _confirmacaoAlvo.set(jid, { pedidoId: pedido.id, valor: alvoVista, em: Date.now() });
  if (_confirmacaoAlvo.size > 2000) _confirmacaoAlvo.delete(_confirmacaoAlvo.keys().next().value);
  falar(jid, l.join('\n'));
}

function tratarConfirmacaoAlvo(jid, texto) {
  const c = _confirmacaoAlvo.get(jid);
  if (!c) return false;
  if (Date.now() - c.em > 60 * 60000) { _confirmacaoAlvo.delete(jid); return false; }
  if (RE_NAO.test(texto)) { _confirmacaoAlvo.delete(jid); falar(jid, 'Tudo bem, deixei o alerta como estava. 👍'); return true; }
  if (!RE_SIM.test(texto)) return false;
  _confirmacaoAlvo.delete(jid);
  const p = E().pedidos.find(x => x.id === c.pedidoId);
  if (!p || ehFinal(p.status)) { falar(jid, 'Esse alerta não está mais ativo. Mande *MEUS ALERTAS* para ver sua lista.'); return true; }
  p.precoAlvo = c.valor; p.ultimoAvisoPreco = null;
  gravar();
  console.log('[AVISOS] ' + p.id + ' alvo trocado para ' + c.valor + ' (parcelado convertido) pela conversa.');
  falar(jid, 'Pronto! 🎯 Seu alerta de *' + encurtar(p.titulo, 70) + '* agora espera *' + brl(c.valor) + '* à vista. Te aviso quando chegar lá.');
  return true;
}

function contextoParaIa(jid, abertos, pend) {
  const l = [];
  if (pend) {
    const atual = Number(pend.leitura?.preco) > 0 ? brl(pend.leitura.preco) : 'ainda não lido';
    l.push('ALERTA EM CRIAÇÃO (o Tico perguntou quanto a pessoa quer pagar): ' + encurtar(pend.titulo || pend.item?.nome || '', 80)
      + ' · preço de agora: ' + atual + (pend.sugestao ? ' · preço sugerido: ' + brl(pend.sugestao.valor) : ''));
  } else l.push('ALERTA EM CRIAÇÃO: nenhum.');
  if (abertos.length) {
    l.push('ALERTAS DA PESSOA:');
    abertos.forEach((p, i) => {
      const prod = E().produtos[p.produto] || {};
      l.push((i + 1) + '. ' + encurtar(p.titulo, 70) + ' · agora ' + (prod.ult?.preco ? brl(prod.ult.preco) : 'sem leitura')
        + ' · seu preço ' + (p.precoAlvo ? brl(p.precoAlvo) : 'qualquer queda boa'));
    });
  } else l.push('ALERTAS DA PESSOA: nenhum.');
  const pc = perguntaCompraPendente(abertos);
  if (pc) l.push('PERGUNTA PENDENTE: o Tico perguntou se a pessoa conseguiu comprar o alerta ' + (abertos.indexOf(pc) + 1) + ' (' + encurtar(pc.titulo, 60) + ').');
  // 23/11/2026: a conversa vem do histórico gravado da PESSOA (todas as
  // identidades, qualquer número do Tico, 30 dias), não só da memória de 6 h
  // daquele jid — trocar de Tico ou reiniciar o servidor não apaga o contexto.
  const h = historicoDaPessoa(jid);
  if (h.length) {
    l.push('CONVERSA ANTERIOR (pode ter sido por outro número do Tico; mais recente por último):');
    for (const x of h) l.push(x.quando + (x.de === 'tico' ? 'Tico: ' : x.de === 'operador' ? 'Equipe: ' : 'Pessoa: ') + x.t.replace(/\s+/g, ' ').slice(0, 300));
  }
  return l.join('\n');
}

function historicoDaPessoa(jid, n = 8) {
  const jids = jidsDaPessoa(jid);
  const corte = Date.now() - 30 * MS_DIA;
  let ms = E().mensagens.filter(m => jids.has(m.jid) && !m.falhou && Date.parse(m.em) >= corte);
  // A mensagem que está sendo respondida já foi gravada: fica de fora.
  if (ms.length && ms[ms.length - 1].de === 'cliente') ms = ms.slice(0, -1);
  let out = ms.slice(-n).map(m => {
    const ts = Date.parse(m.em);
    const quando = Date.now() - ts > 6 * MS_H ? '(' + new Date(ts - 3 * MS_H).toISOString().slice(5, 10).split('-').reverse().join('/') + ') ' : '';
    return { de: m.de === 'cliente' ? 'cliente' : (m.de === 'operador' ? 'operador' : 'tico'), t: String(m.t || ''), quando };
  });
  // Sem histórico gravado (conversa anterior a ele): memória da sessão.
  if (!out.length) out = (_historicoConversa.get(jid) || []).slice(0, -1).slice(-6).map(x => ({ ...x, quando: '' }));
  return out;
}

async function conversarComIa({ jid, numeros, contato, pushName, texto, abertos, ehCliente, membroCdv = null }) {
  if (!_deps.ia || !podeChamarIa(jid)) return false;
  const pend = pendenteDe(jid);
  let r = null;
  try {
    r = await _deps.ia(IA_SISTEMA, 'CONTEXTO:\n' + (membroCdv ? 'A PESSOA É ALUNA DO CLUBE DO VIAJANTE' + (membroCdv.nome ? ' (primeiro nome: ' + String(membroCdv.nome).trim().split(/\s+/)[0] + ')' : '') + '.\n' : '') + contextoParaIa(jid, abertos, pend) + '\n\nMENSAGEM DA PESSOA: ' + String(texto).slice(0, 800), 400);
  } catch (e) { console.warn('[AVISOS] IA falhou: ' + e.message); }
  if (!r || typeof r !== 'object' || !r.acao) return false;
  const resposta = String(r.resposta || '').trim().slice(0, 700);
  const n = Number(r.n);
  const valor = Number(r.valor), pct = Number(r.pct);
  console.log('[AVISOS] IA: ' + r.acao + ' (' + mascarar(numeros[0] || jid) + ').');
  rastrear(jid, 'ia', r.acao + (resposta ? ' · ' + resposta : ''));

  switch (r.acao) {
    case 'definir_alvo':
    case 'aceitar_sugestao':
    case 'qualquer_queda': {
      if (!pend) break;
      const resp = r.acao === 'aceitar_sugestao' ? { tipo: 'ok' }
        : r.acao === 'qualquer_queda' ? { tipo: 'qualquer' }
        : pct > 0 ? { tipo: 'pct', valor: pct }
        : valor > 0 ? { tipo: 'valor', valor } : null;
      if (!resp) break;
      aplicarAlvoPendente({ jid, numeros, contato, pushName, pend, resp });
      return true;
    }
    case 'cancelar_criacao':
      if (!pend) break;
      _criacaoPendente.delete(jid);
      falar(jid, resposta || 'Tudo bem, deixei esse alerta de lado. Quando quiser, é só colar o link de outro produto aqui. 🙂');
      return true;
    case 'listar':
      falar(jid, textoLista(abertos));
      return true;
    case 'parar':
      if (!(n >= 1)) break;
      tratarSairUm(jid, numeros, n);
      return true;
    case 'parar_todos':
      tratarSair(jid, numeros);
      return true;
    case 'comprou':
    case 'nao_comprou': {
      const alvoC = abertos[n - 1] || perguntaCompraPendente(abertos) || alvoCompraSemNumero(abertos);
      if (!alvoC) { falar(jid, textoQualComprou(abertos)); return true; }
      if (r.acao === 'comprou') marcarComprado(jid, alvoC, 'ia', abertos);
      else marcarNaoComprou(jid, alvoC, 'ia');
      return true;
    }
    case 'alvo_parcelado': {
      if (!(valor > 0)) break;
      const alvoP = pend ? null : (abertos[n - 1] || (abertos.length === 1 ? abertos[0] : null));
      if (!pend && !alvoP) break;
      await responderAlvoParcelado({ jid, numeros, contato, pushName, pend, pedido: alvoP, valor, tipo: r.tipo === 'parcela' ? 'parcela' : 'total', parcelas: Number(r.parcelas) > 0 ? Number(r.parcelas) : null });
      return true;
    }
    case 'mudar_alvo': {
      const p = abertos[n - 1];
      if (!p) break;
      const prod = E().produtos[p.produto] || {};
      const atual = prod.ult?.preco || p.precoInicial || null;
      let novo = pct > 0 && atual ? arred(Math.floor(atual * (1 - pct / 100) * 100) / 100) : (valor > 0 ? arred(valor) : null);
      if (!novo) break;
      if (atual && novo >= atual) { falar(jid, 'Esse valor já é igual ou maior que o preço de agora (' + brl(atual) + '). Mande um valor abaixo disso.'); return true; }
      p.precoAlvo = novo; p.ultimoAvisoPreco = null;
      gravar();
      console.log('[AVISOS] ' + p.id + ' alvo trocado para ' + novo + ' pela conversa.');
      falar(jid, 'Pronto! 🎯 Novo preço para *' + encurtar(p.titulo, 70) + '*: *' + brl(novo) + '*' + (atual ? ' (' + Math.round((1 - novo / atual) * 100) + '% abaixo de agora)' : '') + '. Te aviso quando chegar lá.');
      return true;
    }
  }
  // "responder" ou ação que não fechou: vale a resposta da IA, se houver.
  if (!resposta) return false;
  falar(jid, resposta + (pend ? '\n\n' + textoNaoEntendiAlvo(pend) : ''));
  return true;
}

// Pergunta do preço desejado, com a mesma régua da página: até 20% abaixo é
// queda comum, 20–30% acontece às vezes, acima de 30% dificilmente chega.
function textoPerguntaAlvo(item, titulo, preco, sug) {
  const l = ['Achei! 👇', '*' + encurtar(titulo, 100) + '* (' + item.loja + ')', ''];
  if (!preco) {
    l.push('Ainda não consegui ver o preço desse anúncio por aqui, mas vou ficar de olho nele. 👀');
    l.push('');
    l.push('Quanto você gostaria de pagar? Dá uma olhada no preço na loja e me manda um valor, tipo *R$ 150*.');
    l.push('');
    l.push('Se preferir, responda *QUALQUER* que eu te aviso de qualquer queda boa.');
    return l.join('\n');
  }
  const queda = E().config.quedaSemAlvoPct;
  l.push('💰 Hoje ele está por *' + brl(preco) + '*.');
  const h = historicoParaSugestao(item.asin);
  if (h.min90 && h.min90 < preco) {
    l.push('📉 Nos últimos ' + Math.min(90, h.dias) + ' dias, o menor preço que vi foi ' + brl(h.min90) + ' (' + Math.round((1 - h.min90 / preco) * 100) + '% abaixo de hoje).');
  } else if (h.min90) {
    l.push('📉 É o menor preço dos últimos ' + Math.min(90, h.dias) + ' dias.');
    // Média recente bem acima de hoje mostra que é uma boa hora de comprar.
    if (h.mediana30 && h.mediana30 >= preco * 1.03) {
      l.push('📊 No último mês ele costumava ficar em torno de ' + brl(h.mediana30) + '. Hoje está ' + Math.round((1 - preco / h.mediana30) * 100) + '% abaixo disso.');
    }
  } else {
    l.push('📉 Ainda não tenho o histórico de preço dele, então começo a acompanhar a partir de agora.');
  }
  l.push('');
  l.push('Quanto você gostaria de pagar? Pode me mandar do jeito que for mais fácil:');
  l.push('');
  l.push('• um valor, tipo *R$ ' + Math.floor(preco * 0.85) + '*');
  l.push('• um desconto, tipo *15%*');
  if (sug) {
    const porque = /^menor/i.test(sug.motivo || '') ? 'o ' + sug.motivo : Math.round((1 - sug.valor / preco) * 100) + '% abaixo de hoje';
    l.push('• *OK* para eu usar ' + brl(sug.valor) + ' (' + porque + ')');
  }
  l.push('• *QUALQUER* para eu te avisar de qualquer queda boa (' + queda + '% ou mais)');
  l.push('');
  l.push('💡 *Dica do Tico:* quedas de até 20% são as mais comuns. Entre 20% e 30% acontecem de vez em quando, e acima de 30% é bem raro.');
  return l.join('\n');
}
function criarPedidoDaConversa({ jid, numeros, contato, pushName, item, leitura, alvo }) {
  const c = E().config;
  const ct = contato || registrarContato(jid, numeros, pushName);
  if (contato) registrarContato(jid, numeros, pushName);
  guardarProduto(item, leitura);
  const precoAtual = Number(leitura?.preco) > 0 ? arred(leitura.preco) : null;
  const agora = new Date().toISOString();
  const pedido = {
    id: 'AV' + (++E().seq),
    codigo: novoCodigo(), nome: String(ct.nome || pushName || 'Cliente WhatsApp').slice(0, 60),
    telefone: (ct.numeros || [])[0] || numeros[0] || '',
    produto: item.asin, loja: item.loja,
    titulo: String(leitura?.titulo || item.nome || '').slice(0, 200),
    precoInicial: precoAtual, precoAlvo: alvo != null && (!precoAtual || alvo < precoAtual) ? arred(alvo) : null,
    status: 'ativo', jid,
    criadoEm: agora, ativadoEm: agora,
    expiraEm: new Date(Date.now() + c.validadeDias * MS_DIA).toISOString(),
    avisos: [], ultimoAvisoPreco: null, ultimoAvisoEm: null,
    origem: { canal: 'whatsapp' },
  };
  E().pedidos.push(pedido);
  gravar();
  console.log('[AVISOS] Pedido ' + pedido.id + ' pelo WhatsApp (' + pedido.loja + ' ' + pedido.produto + ', alvo ' + (pedido.precoAlvo ?? '—') + ').');
  return {
    pedido,
    texto: textoConfirmacao(pedido, c),
  };
}

function textoConfirmacao(pedido, c) {
  const l = ['Prontinho! 🔔 Já estou de olho em *' + encurtar(pedido.titulo, 80) + '*.', ''];
  const ini = pedido.precoInicial;
  if (pedido.precoAlvo) {
    l.push('🎯 Seu preço: *' + brl(pedido.precoAlvo) + '*' + (ini ? ' (' + Math.round((1 - pedido.precoAlvo / ini) * 100) + '% abaixo de hoje)' : ''));
    l.push('');
    l.push('Quando chegar lá, eu te aviso por aqui.' + (c.avisarQuedaParcial ? ' E se ele cair ' + c.quedaParcialPct + '% ou mais no caminho, também te conto.' : ''));
    if (ini && 1 - pedido.precoAlvo / ini > 0.3) {
      l.push('');
      l.push('💡 *Dica do Tico:* acima de 30% de desconto é bem raro chegar. Se quiser ajustar, é só me dizer o novo valor.');
    }
  } else {
    l.push('Assim que o preço cair ' + c.quedaSemAlvoPct + '% ou mais, eu te aviso por aqui.');
  }
  l.push('');
  l.push('Quer ver seus alertas? É só mandar *MEUS ALERTAS*. Para parar, mande *SAIR*.');
  return l.join('\n');
}
// ── Compra (06/11/2026) ─────────────────────────────────────────────────────
// A loja não conta quem comprou, então a única fonte é a pessoa. COMPREI (n)
// encerra o alerta; a pergunta "conseguiu comprar?" sai perguntaCompraHoras
// depois de um aviso sem resposta (perguntasDeCompra, na varredura).
const MS_PERGUNTA_VALE = 48 * MS_H;

// Pergunta de compra ainda sem resposta (a mais recente), entre os abertos.
function perguntaCompraPendente(abertos) {
  let melhor = null;
  for (const p of abertos) {
    const q = p.perguntaCompra;
    if (!q || q.respondidaEm || Date.now() - Date.parse(q.em) > MS_PERGUNTA_VALE) continue;
    if (!melhor || q.em > melhor.perguntaCompra.em) melhor = p;
  }
  return melhor;
}

// COMPREI sem número: o alerta avisado mais recentemente (3 dias); só um aberto = ele.
function alvoCompraSemNumero(abertos) {
  const avisados = abertos.filter(p => p.ultimoAvisoEm && Date.now() - Date.parse(p.ultimoAvisoEm) < 3 * MS_DIA)
    .sort((a, b) => String(b.ultimoAvisoEm).localeCompare(String(a.ultimoAvisoEm)));
  if (avisados.length) return avisados[0];
  return abertos.length === 1 ? abertos[0] : null;
}

function textoQualComprou(abertos) {
  if (!abertos.length) return 'Você não tem alertas ativos agora. Quando quiser acompanhar outro produto, é só colar aqui o link dele. 🙂';
  return 'Qual deles você comprou? Responda *COMPREI* + o número (ex.: *COMPREI 1*).\n\n'
    + abertos.map((p, i) => (i + 1) + '. ' + encurtar(p.titulo, 70)).join('\n');
}

function marcarComprado(jid, p, via, abertos) {
  const agora = new Date().toISOString();
  p.status = 'comprado'; p.compradoEm = agora; p.motivoFim = 'cliente comprou';
  p.respostaCompra = { em: agora, resposta: 'comprou', via, precoUltimoAviso: p.ultimoAvisoPreco || null };
  if (p.perguntaCompra && !p.perguntaCompra.respondidaEm) p.perguntaCompra.respondidaEm = agora;
  // Aviso desse alerta que ainda estava na fila não sai mais.
  for (let i = _filaEnvio.length - 1; i >= 0; i--) {
    const f = _filaEnvio[i];
    if (!f.resposta && (f.pedidoId === p.id || f.pedidoPergunta === p.id)) _filaEnvio.splice(i, 1);
  }
  gravar();
  console.log('[AVISOS] ' + p.id + ' comprado (' + via + ').');
  const resto = (abertos || []).filter(x => x !== p && !ehFinal(x.status));
  falar(jid, 'Que ótimo! 🎉 Boa compra! Parei os avisos de *' + encurtar(tituloCurto(p.titulo), 80) + '*.'
    + (resto.length ? '\n\nSigo de olho ' + (resto.length === 1 ? 'no seu outro alerta' : 'nos seus outros ' + resto.length + ' alertas') + '. Mande *MEUS ALERTAS* para ver a lista.'
      : '\n\nQuando quiser acompanhar outro produto, é só colar aqui o link dele.'));
}

function marcarNaoComprou(jid, p, via) {
  const agora = new Date().toISOString();
  p.respostaCompra = { em: agora, resposta: 'nao_comprou', via };
  if (p.perguntaCompra && !p.perguntaCompra.respondidaEm) p.perguntaCompra.respondidaEm = agora;
  gravar();
  console.log('[AVISOS] ' + p.id + ' ainda não comprado (' + via + ').');
  falar(jid, 'Beleza! Continuo de olho em *' + encurtar(p.titulo, 70) + '* e te aviso se o preço cair mais. 👀');
}

// Comandos de compra sem IA. Devolve true quando tratou a mensagem.
function tratarCompra(jid, numeros, contato, texto, abertos) {
  const mC = RE_COMPREI.exec(texto);
  if (mC) {
    if (!abertos.length) { falar(jid, textoQualComprou(abertos)); return true; }
    const n = mC[1] ? Number(mC[1]) : null;
    if (n && !abertos[n - 1]) { falar(jid, 'Não achei o alerta ' + n + '.\n\n' + textoQualComprou(abertos)); return true; }
    const p = n ? abertos[n - 1] : (perguntaCompraPendente(abertos) || alvoCompraSemNumero(abertos));
    if (!p) { falar(jid, textoQualComprou(abertos)); return true; }
    marcarComprado(jid, p, 'comando', abertos);
    return true;
  }
  const pc = perguntaCompraPendente(abertos);
  if (!pc) return false;
  if (RE_SIM_COMPRA.test(texto)) { marcarComprado(jid, pc, 'pergunta', abertos); return true; }
  if (RE_NAO_COMPREI.test(texto)) { marcarNaoComprou(jid, pc, 'pergunta'); return true; }
  return false;
}

function textoPerguntaCompra(p) {
  return 'Oi! Conseguiu comprar *' + encurtar(tituloCurto(p.titulo), 80) + '*?'
    + (p.ultimoAvisoPreco ? '\n\nTe avisei quando ele estava em *' + brl(p.ultimoAvisoPreco) + '*.' : '')
    + '\n\nResponda *SIM* se comprou (eu paro os avisos dele) ou *NÃO* que eu continuo de olho.';
}

// Roda na varredura (já dentro da janela e com a conta conectada).
function perguntasDeCompra(res) {
  const cfg = E().config;
  if (cfg.perguntaCompra === false) return;
  const espera = Math.max(1, Number(cfg.perguntaCompraHoras) || 8) * MS_H;
  const hoje = diaSP();
  const perguntadosHoje = new Set(E().pedidos.filter(p => p.perguntaCompra && diaSP(Date.parse(p.perguntaCompra.em)) === hoje).map(p => p.jid));
  const naFila = new Set(_filaEnvio.map(f => f.jid));
  for (const p of E().pedidos) {
    if (p.status !== 'ativo' || !p.jid || p.pausado || !p.ultimoAvisoEm) continue;
    const avisoTs = Date.parse(p.ultimoAvisoEm);
    const idade = Date.now() - avisoTs;
    if (idade < espera || idade > MS_PERGUNTA_VALE) continue;
    if (p.perguntaCompra && p.perguntaCompra.avisoEm === p.ultimoAvisoEm) continue;   // já perguntou sobre esse aviso
    if (p.respostaCompra && Date.parse(p.respostaCompra.em) > avisoTs) continue;        // já respondeu depois do aviso
    if (perguntadosHoje.has(p.jid) || naFila.has(p.jid)) continue;
    if (atendimentoAtivo(p.jid)) continue;
    const avisoEm = p.ultimoAvisoEm;
    perguntadosHoje.add(p.jid);
    naFila.add(p.jid);
    enfileirarEnvio(p.jid, textoPerguntaCompra(p), {
      pedidoPergunta: p.id,
      aoEnviar: () => {
        p.perguntaCompra = { em: new Date().toISOString(), avisoEm };
        anotarConversa(p.jid, 'tico', textoPerguntaCompra(p));
        gravar();
        console.log('[AVISOS] Pergunta de compra enviada — ' + p.id + '.');
      },
    });
    res.perguntas = (res.perguntas || 0) + 1;
  }
}

function tratarSairUm(jid, numeros, n) {
  _criacaoPendente.delete(jid);
  const contato = contatoPorJid(jid) || numeros.map(contatoPorTelefone).find(Boolean) || null;
  const abertos = pedidosAbertosDe(jid, numeros, contato);
  if (!abertos.length) { if (contato) falar(jid, 'Você não tem alertas ativos no momento.'); return; }
  const p = abertos[n - 1];
  if (!p) { falar(jid, 'Não achei o alerta ' + n + '.\n\n' + textoLista(abertos)); return; }
  p.status = 'cancelado'; p.canceladoEm = new Date().toISOString(); p.motivoFim = 'cliente mandou SAIR ' + n;
  gravar();
  console.log('[AVISOS] SAIR ' + n + ' de ' + mascarar(numeros[0] || jid) + ' — ' + p.id + ' cancelado.');
  const resto = abertos.filter(x => x !== p);
  falar(jid, 'Feito, parei o alerta de *' + encurtar(p.titulo, 80) + '*.'
    + (resto.length ? '\n\n' + textoLista(resto) : '\n\nVocê não tem mais alertas ativos. Para criar um, cole aqui o link do produto.'));
}

// ── Consulta pela página (código no WhatsApp) ───────────────────────────────
// A pessoa digita o número na página, o Tico manda um código de 6 dígitos
// nesse WhatsApp e só com o código a lista aparece. Só vai código para quem já
// falou com o número dos alertas (regra de não mandar mensagem a quem não pediu).
const _codigosConsulta = new Map();   // telefone → { codigo, exp, tentativas }
const _sessoesConsulta = new Map();   // token → { numeros, jid, exp }

export function pedirCodigoConsulta(telefoneBruto, ip) {
  const tel = normalizarTelefone(telefoneBruto);
  if (!tel) return { ok: false, erro: 'Confira o WhatsApp: DDD + número, só números.' };
  if (!limitarIp(ip, 'consulta-codigo', 8, MS_H)) return { ok: false, erro: 'Muitas tentativas. Espere alguns minutos.' };
  if (!limitarIp('tel:' + tel, 'consulta-codigo-tel', 4, MS_H)) return { ok: false, erro: 'Já mandamos vários códigos para esse número. Espere alguns minutos.' };
  const cfg = E().config;
  const generico = { ok: true, mensagem: 'Se esse número já ativou alertas com o Tico, o código chega no WhatsApp em instantes.' };
  const contato = contatoPorTelefone(tel);
  if (!contato || !contato.jid) {
    const aguardando = E().pedidos.some(p => p.status === 'aguardando' && [...variantesTelefone(p.telefone)].some(v => variantesTelefone(tel).has(v)));
    if (aguardando) return { ok: false, erro: 'Seus alertas ainda não foram ativados. Mande a mensagem de ativação para o Tico no WhatsApp e tente de novo.' };
    return generico;
  }
  if (!contaParaEnvio({ jid: contato.jid, resposta: true })) return { ok: false, erro: 'O WhatsApp do Tico está fora do ar agora. Tente de novo em alguns minutos.' };
  const codigo = String(100000 + Math.floor(Math.random() * 900000));
  _codigosConsulta.set(tel, { codigo, exp: Date.now() + 10 * 60000, tentativas: 0 });
  enfileirarEnvio(contato.jid, 'Seu código para ver seus alertas no site: *' + codigo + '*\n\nVale por 10 minutos. Se não foi você que pediu, é só ignorar.', { resposta: true });
  console.log('[AVISOS] Código de consulta para ' + mascarar(tel) + '.');
  return generico;
}

export function entrarConsulta(telefoneBruto, codigoBruto, ip) {
  const tel = normalizarTelefone(telefoneBruto);
  const cod = String(codigoBruto || '').replace(/\D+/g, '');
  if (!tel || cod.length !== 6) return { ok: false, erro: 'Confira o número e o código de 6 dígitos.' };
  if (!limitarIp(ip, 'consulta-entrar', 20, MS_H)) return { ok: false, erro: 'Muitas tentativas. Espere alguns minutos.' };
  const reg = _codigosConsulta.get(tel);
  if (!reg || Date.now() > reg.exp) return { ok: false, erro: 'Código vencido. Peça um novo.' };
  if (reg.codigo !== cod) {
    reg.tentativas++;
    if (reg.tentativas >= 5) _codigosConsulta.delete(tel);
    return { ok: false, erro: 'Código errado. Confira a mensagem do Tico.' };
  }
  _codigosConsulta.delete(tel);
  const contato = contatoPorTelefone(tel);
  const token = createHash('sha256').update(tel + ':' + Date.now() + ':' + Math.random()).digest('hex').slice(0, 40);
  _sessoesConsulta.set(token, { tel, jid: contato?.jid || null, exp: Date.now() + 30 * 60000 });
  if (_sessoesConsulta.size > 2000) _sessoesConsulta.delete(_sessoesConsulta.keys().next().value);
  return { ok: true, token, ...listaConsulta(token) };
}

function sessaoConsulta(token) {
  const s = _sessoesConsulta.get(String(token || ''));
  if (!s || Date.now() > s.exp) { _sessoesConsulta.delete(String(token || '')); return null; }
  return s;
}

function serieDoProduto(prod, chave) {
  // Grafico: a serie dos avisos, completada com a do monitor (nossa + Keepa)
  // nos dias sem leitura dos avisos — o grafico ja nasce com meses de dados.
  const mapa = { ...(prod?.dias || {}) };
  try {
    const h = chave ? historicoMonitor(chave) : null;
    const corte = diaSP(Date.now() - 120 * MS_DIA);
    for (const s of [h?.serie || [], h?.serieKeepa || []])
      for (const { d, v } of s) if (d >= corte && mapa[d] === undefined && v > 0) mapa[d] = v;
  } catch (e) { /* grafico com o que tem */ }
  const dias = Object.entries(mapa).sort(([a], [b]) => a.localeCompare(b)).map(([d, p]) => ({ d, p }));
  const leituras = (prod?.leituras || []).map(x => ({ em: x.em, p: x.p }));
  const todos = [...dias.map(x => x.p), ...leituras.map(x => x.p)];
  return {
    dias, leituras,
    min: todos.length ? Math.min(...todos) : null,
    max: todos.length ? Math.max(...todos) : null,
  };
}

export function listaConsulta(token) {
  const s = sessaoConsulta(token);
  if (!s) return { ok: false, erro: 'Sua sessão venceu. Peça um código novo.', sessao: false };
  const contato = s.jid ? contatoPorJid(s.jid) : contatoPorTelefone(s.tel);
  const abertos = pedidosAbertosDe(s.jid, [s.tel], contato);
  return {
    ok: true,
    nome: contato?.nome || abertos[0]?.nome || '',
    limite: E().config.limitePorCliente,
    quedaSemAlvoPct: E().config.quedaSemAlvoPct,
    alertas: abertos.map((p, i) => {
      const prod = E().produtos[p.produto] || {};
      return {
        id: p.id, n: i + 1, titulo: p.titulo, loja: p.loja, imagem: prod.imagem || null,
        status: p.status, pausado: !!p.pausado, porNome: !!p.porNome,
        precoInicial: p.precoInicial, precoAlvo: p.precoAlvo,
        precoAtual: prod.ult?.preco ?? null, disponivel: prod.ult ? prod.ult.disponivel !== false : null,
        melhor: (() => { const mo = prod.asin ? melhorOferta(prod) : null; return mo ? { preco: mo.preco, loja: mo.prod.loja, cupom: mo.cupom || null, precoCartao: mo.precoCartao || null } : null; })(),
        lidoEm: prod.lidoEm || null, criadoEm: p.criadoEm, expiraEm: p.expiraEm,
        avisos: (p.avisos || []).map(a => ({ em: a.em, preco: a.preco, tipo: a.tipo })),
        serie: serieDoProduto(prod, p.produto),
      };
    }),
  };
}

export function pararPelaConsulta(token, id) {
  const s = sessaoConsulta(token);
  if (!s) return { ok: false, erro: 'Sua sessão venceu. Peça um código novo.', sessao: false };
  const contato = s.jid ? contatoPorJid(s.jid) : contatoPorTelefone(s.tel);
  const p = pedidosAbertosDe(s.jid, [s.tel], contato).find(x => x.id === id);
  if (!p) return { ok: false, erro: 'Alerta não encontrado.' };
  p.status = 'cancelado'; p.canceladoEm = new Date().toISOString(); p.motivoFim = 'cliente parou pelo site';
  gravar();
  console.log('[AVISOS] ' + p.id + ' parado pelo site (' + mascarar(s.tel) + ').');
  return listaConsulta(token);
}

function responder(jid, texto, forcar = false) {
  const ult = _ultimaRespostaPorJid.get(jid) || 0;
  if (!forcar && Date.now() - ult < 30000) { rastrear(jid, 'resposta-suprimida', texto); return; }
  _ultimaRespostaPorJid.set(jid, Date.now());
  anotarConversa(jid, 'tico', texto);
  rastrear(jid, 'resposta', texto);
  enfileirarEnvio(jid, texto, { resposta: true });
}

// ── Fila de envio (uma mensagem por vez, espaçadas) ─────────────────────────
function enfileirarEnvio(jid, texto, meta = {}) {
  const item = { jid, texto, ...meta, em: Date.now() };
  // Resposta a quem acabou de falar com a gente vai na frente.
  if (meta.resposta) _filaEnvio.unshift(item); else _filaEnvio.push(item);
  processarFila();
}

let _avisoFilaParadaEm = 0;
async function processarFila() {
  if (_enviando) return;
  _enviando = true;
  try {
    while (_filaEnvio.length) {
      const c = E().config;
      // Rodízio: cada mensagem sai pelo número dono da conversa. Dono fora do
      // ar = a mensagem espera (as outras seguem); depois de reatribuirAposH
      // ela sai por outro número com o aviso da troca.
      let item = _filaEnvio.find(it => !!contaParaEnvio(it));
      if (!item) {
        if (Date.now() - _avisoFilaParadaEm > 10 * 60000) {
          _avisoFilaParadaEm = Date.now();
          // 23/11/2026: a mensagem espera o número DONO da conversa; o texto
          // antigo ("nenhum apto") parecia todos os Ticos fora.
          const donos = [...new Set(_filaEnvio.map(it => it.conta || (donoDe(it.jid) || {}).conta || c.conta || '—'))];
          const aptas = contasAptas();
          console.warn('[AVISOS] Fila do Tico parada: ' + _filaEnvio.length + ' mensagem(ns) esperando o número dono voltar (' + donos.join(', ') + ')'
            + ' — troca de número depois de ' + (Number(c.reatribuirAposH) || 0) + ' h fora; aptos agora: ' + (aptas.join(', ') || 'nenhum') + '.');
        }
        rastrear(_filaEnvio[0]?.jid || '', 'conta-desconectada', (donoDe(_filaEnvio[0]?.jid || '') || {}).conta || c.conta || 'nenhuma');
        break;
      }
      if (!item.resposta) {
        const [a, b] = c.espacoEntreEnviosS;
        const espera = (a + Math.random() * Math.max(0, b - a)) * 1000 - (Date.now() - _ultimoEnvioEm);
        if (espera > 0) await new Promise(r => setTimeout(r, espera));
      }
      const idx = _filaEnvio.indexOf(item);
      if (idx < 0) continue;
      const alvo = contaParaEnvio(item);
      if (!alvo) continue;
      _filaEnvio.splice(idx, 1);
      const contaEnvio = alvo.conta;
      const dono = donoDe(item.jid);
      const avisarTroca = alvo.troca && !(dono && dono.conta === contaEnvio && dono.trocaEm);
      const textoFinal = avisarTroca ? TEXTO_TROCA + '\n\n' + item.texto : item.texto;
      try {
        let img = null;
        if (typeof item.imagem === 'function') { try { img = await item.imagem(); } catch (e) { img = null; } }
        if (img) {
          try { await _deps.enviarDm(contaEnvio, item.jid, { imagem: img, legenda: textoFinal }); }
          catch (e) {
            console.warn('[AVISOS] Envio com imagem falhou (' + e.message + ') — indo só o texto.');
            await _deps.enviarDm(contaEnvio, item.jid, textoFinal);
          }
        } else await _deps.enviarDm(contaEnvio, item.jid, textoFinal);
        _ultimoEnvioEm = Date.now();
        if (alvo.troca) {
          definirDono(item.jid, [], contaEnvio, { trocaEm: new Date().toISOString() });
          console.log('[AVISOS] Conversa com ' + mascarar(digitosDeJid(item.jid) || item.jid) + ' passou para ' + contaEnvio + ' (número antigo fora do ar).');
        } else if (!dono) definirDono(item.jid, [], contaEnvio);
        registrarMensagem(item.jid, item.de || 'tico', textoFinal, { pedido: item.pedidoId || null, aviso: !!item.pedidoId, imagem: !!img, manual: !!item.manual, conta: contaEnvio });
        if (item.aoEnviar) { try { item.aoEnviar(); } catch (e) {} }
      } catch (e) {
        console.warn('[AVISOS] Envio para ' + mascarar(digitosDeJid(item.jid) || item.jid) + ' por ' + contaEnvio + ' falhou: ' + e.message);
        rastrear(item.jid, 'envio-falhou', contaEnvio + ': ' + e.message);
        registrarMensagem(item.jid, item.de || 'tico', item.texto, { pedido: item.pedidoId || null, aviso: !!item.pedidoId, falhou: String(e.message || e).slice(0, 160), conta: contaEnvio });
        if (item.aoFalhar) { try { item.aoFalhar(e); } catch (e2) {} }
      }
      if (item.resposta) await new Promise(r => setTimeout(r, 2500));
    }
  } finally { _enviando = false; }
}

// ── Varredura de preços ─────────────────────────────────────────────────────
function produtosBase() {
  const chaves = new Set(E().pedidos.filter(p => p.status === 'ativo' && p.produto && !p.porNome).map(p => p.produto));
  return [...chaves].map(k => E().produtos[k]).filter(Boolean);
}
// Base + o mesmo produto nas outras lojas (equivalentes ativos).
function produtosVigiados() {
  const out = new Map();
  for (const p of produtosBase()) {
    out.set(p.asin, p);
    for (const eq of p.equivalentes || []) {
      if (eq.ativo === false) continue;
      const q = E().produtos[eq.chave];
      if (q) out.set(q.asin, q);
    }
  }
  return [...out.values()];
}

// Leitura devida: o produto pedido quando vence o intervalo da loja dele, e
// junto as outras lojas vinculadas a ele (mesma cadência do link do cliente,
// 06/11/2026). Outra loja que também é produto pedido de outro alerta segue
// também a cadência própria.
function devidosParaLeitura() {
  const out = new Map();
  for (const p of produtosBase()) {
    if (!vencidos(p)) continue;
    out.set(p.asin, p);
    for (const eq of p.equivalentes || []) {
      if (eq.ativo === false) continue;
      const q = E().produtos[eq.chave];
      if (q) out.set(q.asin, q);
    }
  }
  return [...out.values()];
}

function vencidos(p) {
  if (p.falhaEm && Date.now() - Date.parse(p.falhaEm) < FALHA_RETENTAR_MS) return false;
  const h = Number(E().config.intervaloHoras[p.loja]) || 4;
  return !p.lidoEm || Date.now() - Date.parse(p.lidoEm) >= h * MS_H - 5 * 60000;
}

async function lerProdutos(lista) {
  const amazon = lista.filter(p => p.loja === 'Amazon');
  const outros = lista.filter(p => p.loja !== 'Amazon');
  let lidos = 0;
  for (let i = 0; i < amazon.length; i += 10) {
    const lote = amazon.slice(i, i + 10);
    try {
      const mapa = await lerPrecosAmazonEmLote(lote.map(itemDoProduto));
      for (const p of lote) {
        const l = mapa.get(p.asin);
        if (l && l.preco > 0) { registrarLeitura(p, l); lidos++; }
        else anotarFalhaLeitura(p, 'não consegui ler o preço agora (a API da Amazon não devolveu este produto) — mantido o último preço lido');
      }
    } catch (e) {
      console.warn('[AVISOS] Leitura Amazon falhou: ' + e.message);
      break;
    }
  }
  for (const p of outros) {
    try {
      const l = await lerPrecoProduto(itemDoProduto(p));
      if (l && l.preco > 0) {
        registrarLeitura(p, l); lidos++;
        // Mesma visita (25/11/2026): a página que acabou de dar o preço fica
        // guardada; se o cupom está devido, confere agora sem abrir outra.
        if (p.loja === 'Mercado Livre' && precisaConferirCupom(p)) { try { await conferirCupomMl(p); } catch (e) { /* segue */ } }
      }
      else if (l && l.disponivel === false) anotarFalhaLeitura(p, 'sem oferta na loja (a loja mostra o produto indisponível)', { semOferta: true });
      else anotarFalhaLeitura(p, 'não consegui ler o preço agora (a página abriu sem preço) — mantido o último preço lido');
    } catch (e) {
      anotarFalhaLeitura(p, motivoDaFalhaLeitura(e), { semOferta: !!e?.semOfertaLoja });
    }
    await new Promise(r => setTimeout(r, 1500 + Math.random() * 1500));
  }
  return lidos;
}

// O que o pedido merece agora, dado o preço lido. null = nada a avisar.
export function avaliarPedido(pedido, preco, cfg = E().config) {
  if (!(preco > 0)) return null;
  const ref = pedido.ultimoAvisoPreco;
  // 07/11/2026 (pedido 4507, decisão do Davi): além da nova queda de
  // novaQuedaPct, avisa de novo quando o preço subiu depois do último aviso
  // (marcado em subiuDesdeAviso) e voltou ao último preço avisado ou menos.
  // Sem isso, uma queda de 3% difícil de chegar travava o alerta para sempre.
  const retorno = !!(ref && pedido.subiuDesdeAviso && preco <= ref + 0.009);
  if (ref && !retorno && preco > ref * (1 - cfg.novaQuedaPct / 100)) return null;
  const ini = pedido.precoInicial;
  if (pedido.precoAlvo) {
    if (preco <= pedido.precoAlvo) return { tipo: 'alvo', retorno };
    if (cfg.avisarQuedaParcial && ini && preco <= ini * (1 - cfg.quedaParcialPct / 100)) return { tipo: 'parcial', retorno };
    return null;
  }
  if (ini && preco <= ini * (1 - cfg.quedaSemAlvoPct / 100)) return { tipo: 'queda', retorno };
  return null;
}

// Preço subiu pelo menos novaQuedaPct acima do último aviso: marca, para o
// alerta voltar a sair quando ele retornar ao último preço avisado.
function marcarSubida(pedido, preco, cfg = E().config) {
  const ref = pedido.ultimoAvisoPreco;
  if (!ref || !(preco > 0) || pedido.subiuDesdeAviso) return;
  if (preco >= ref * (1 + cfg.novaQuedaPct / 100)) {
    pedido.subiuDesdeAviso = { em: new Date().toISOString(), preco: arred(preco) };
    console.log('[AVISOS] Pedido ' + pedido.id + ': subiu para ' + brl(preco) + ' (último aviso ' + brl(ref) + ') — avisa de novo se voltar.');
  }
}

function avisosHoje(jid) {
  const hoje = diaSP();
  return E().envios.filter(e => e.jid === jid && e.dia === hoje).length;
}

const NOME_PROVISORIO = /^Produto MLB\d+$/i;

// Nome real do produto do ML a partir da página (o mesmo leitor do cupom).
// Corrige o produto e os pedidos dele que ficaram com "Produto MLB...".
function aplicarTituloLido(p, titulo) {
  const t = String(titulo || '').replace(/\s*[|\-–]\s*Mercado Livre\s*$/i, '').trim();
  if (!t || NOME_PROVISORIO.test(t)) return false;
  if (p.titulo && !NOME_PROVISORIO.test(p.titulo)) return false;
  p.titulo = t.slice(0, 200);
  for (const ped of E().pedidos) if (ped.produto === p.asin && (!ped.titulo || NOME_PROVISORIO.test(ped.titulo))) ped.titulo = p.titulo;
  console.log('[AVISOS] Nome de ' + p.asin + ' lido na página: "' + p.titulo + '".');
  return true;
}

// Devolve { link, preco, titulo } ou { erro } com o motivo do descarte da
// montagem (antes virava só "a loja não confirmou o preço agora").
async function montarLink(p, cupom = null) {
  // Sem nome real a montagem do ML descarta o item ("sem nome do produto").
  if (p.loja === 'Mercado Livre' && p.url && (!p.titulo || NOME_PROVISORIO.test(p.titulo))
      && !(p.tituloPaginaEm && Date.now() - Date.parse(p.tituloPaginaEm) < MS_H)) {
    p.tituloPaginaEm = new Date().toISOString();
    try { const r = await cupomDaPaginaParaCatalogoMl(p.url, p.ult?.preco || null, { motivo: 'manual' }); if (r?.titulo && aplicarTituloLido(p, r.titulo)) gravar(); } catch (e) { /* segue */ }
  }
  const item = itemDoProduto(p);
  let montado = null;
  if (p.loja === 'Amazon') montado = await _deps.montarAmazon([p.asin], 'nenhum');
  else if (p.loja === 'Shopee') montado = await _deps.montarShopee([item], 'nenhum');
  else if (p.loja === 'Mercado Livre') montado = await _deps.montarMl([item], cupomParaMontagem(cupom) || 'nenhum', { motivoPagina: 'avisos-envio' });
  const o = montado?.prontos?.[0];
  if (!o?.produto?.link) {
    const d = montado?.descartados?.[0];
    return { erro: d?.motivo ? String(d.motivo).slice(0, 220) : 'a montagem do link não devolveu o produto' };
  }
  const preco = Number(o.precoFinal ?? o.produto.preco);
  return { link: o.produto.link, preco: preco > 0 ? arred(preco) : null, titulo: o.produto.titulo || p.titulo };
}

// Preço relido na montagem do link, levado para a mesma base do melhor preço
// (06/11/2026). Com Pix declarado, a montagem pode devolver o preço no cartão
// (com cupom) ou já o do Pix; daqui sai sempre { preco: Pix, precoCartao }.
function confirmarPrecos(mo, precoLido) {
  const v = Number(precoLido);
  if (!mo?.pixPct || !mo.precoCartao || !(v > 0)) return { preco: v, precoCartao: null, pixPct: null };
  const f = 1 - mo.pixPct / 100;
  // Já veio no Pix e bate com o esperado (o ML aplica cupom e Pix em ordens
  // diferentes conforme o bloco: R$ 546,28 x R$ 551,08) — vale o maior, o que
  // a página mostra, e o cartão já calculado.
  if (v < mo.precoCartao * 0.97 && Math.abs(v - mo.preco) / mo.preco <= 0.02) {
    return { preco: arred(Math.max(v, mo.preco)), precoCartao: mo.precoCartao, pixPct: mo.pixPct };
  }
  const cartao = v >= mo.precoCartao * 0.97 ? v : arred(v / f);
  return { preco: arred(cartao * f), precoCartao: cartao, pixPct: mo.pixPct };
}

// Título curto para a mensagem: até o primeiro separador e no máximo ~70 caracteres.
function tituloCurto(t) {
  let s = String(t || '').replace(/\s+/g, ' ').trim();
  const corte = s.search(/\s[-–|]\s|,/);
  if (corte >= 20) s = s.slice(0, corte).trim();
  if (s.length > 70) { s = s.slice(0, 70); const esp = s.lastIndexOf(' '); if (esp > 40) s = s.slice(0, esp); s = s.replace(/[\s,;:–-]+$/, '') + '…'; }
  return s;
}

// "do Mercado Livre", "na Amazon", "da Shopee": artigo certo para o nome da loja.
const LOJAS_MASCULINAS = new Set(['Mercado Livre']);
function comLoja(prep, loja) {
  const m = LOJAS_MASCULINAS.has(loja);
  return (prep === 'em' ? (m ? 'no' : 'na') : (m ? 'do' : 'da')) + ' ' + loja;
}

function textoDoAviso(pedido, preco, tipo, link, extra = {}) {
  const linhas = [];
  const outraLoja = extra.loja && pedido.loja && extra.loja !== pedido.loja;
  // Outra loja (07/11/2026, decisão do Davi): diz claramente que é outra loja,
  // mostra o preço de agora na loja que a pessoa pediu e pede para conferir —
  // o equivalente vem de comparação de títulos e pode ser outra versão.
  if (tipo === 'alvo') linhas.push(outraLoja ? '🔔 *Chegou no seu preço, em outra loja!*' : '🔔 *Chegou no seu preço!*');
  else if (outraLoja) linhas.push('🔔 *Achei mais barato em outra loja!*');
  else linhas.push('🔔 *Baixou o preço!*');
  linhas.push('');
  linhas.push('*' + tituloCurto(pedido.titulo) + '*');
  if (extra.retorno) linhas.push('O preço tinha subido e voltou ao menor valor que te avisei.');
  linhas.push('');
  if (outraLoja) {
    const pix = extra.precoCartao && extra.precoCartao - preco >= 0.01;
    linhas.push('🏪 ' + extra.loja + ': *' + brl(preco) + (pix ? ' no Pix' : '') + '*');
    if (pix) linhas.push('💳 ' + brl(extra.precoCartao) + ' no cartão');
    if (extra.precoLojaPedida > 0) linhas.push('🛒 ' + pedido.loja + ' (o link que você pediu): ' + brl(extra.precoLojaPedida));
  } else if (extra.precoCartao && extra.precoCartao - preco >= 0.01) {
    linhas.push('💰 Agora: *' + brl(preco) + ' no Pix*');
    linhas.push('💳 ' + brl(extra.precoCartao) + ' no cartão');
  } else linhas.push('💰 Agora: *' + brl(preco) + '*');
  if (extra.cupom && ehCupomPagina(extra.cupom)) linhas.push('🎟️ Com o cupom *' + extra.cupom.slice(PREFIXO_CUPOM_PAGINA.length) + '* do anúncio (sem código: é só resgatar na página antes de comprar)');
  else if (extra.cupom) linhas.push('🎟️ Usando o cupom *' + extra.cupom + '* (aparece no anúncio)');
  if (pedido.precoAlvo) {
    if (preco <= pedido.precoAlvo) linhas.push('🎯 Seu preço: ' + brl(pedido.precoAlvo) + ' ✅');
    else linhas.push('🎯 Seu preço: ' + brl(pedido.precoAlvo) + ' (faltam ' + brl(preco - pedido.precoAlvo) + ')');
  }
  if (pedido.precoInicial && pedido.precoInicial - preco >= 0.01) {
    linhas.push('💸 ' + brl(pedido.precoInicial - preco) + ' a menos do que quando você pediu (' + brl(pedido.precoInicial) + ')');
  }
  linhas.push('');
  linhas.push('👉 ' + link);
  linhas.push('');
  if (outraLoja) linhas.push('⚠️ Parece ser o mesmo produto: confira modelo, vendedor e frete antes de comprar. Seu alerta ' + comLoja('de', pedido.loja) + ' continua ativo.');
  linhas.push('_Preço de agora, pode mudar a qualquer momento._');
  linhas.push('');
  linhas.push('Comprou? Responda *COMPREI* que eu paro os avisos desse produto. Para parar todos, responda *SAIR*.');
  return linhas.join('\n');
}

// Preço de agora (com cupom do anúncio) na loja que a pessoa pediu, quando o
// aviso sai por outra loja; null se for a mesma loja ou sem leitura.
function precoDaLojaPedida(pedido, mo) {
  const pp = E().produtos[pedido.produto];
  if (!pp || !mo?.prod || pp === mo.prod) return null;
  const ef = precoEfetivo(pp);
  return ef?.preco > 0 ? ef.preco : null;
}

// Põe o aviso de um pedido na fila de envio e registra quando sai de fato.
function enfileirarAviso(pedido, mo, m, tipo, extraMeta = {}) {
  const texto = textoDoAviso(pedido, m.preco, tipo, m.link, { loja: mo.prod.loja, cupom: mo.cupom, precoCartao: m.precoCartao || null, precoLojaPedida: precoDaLojaPedida(pedido, mo), retorno: !!extraMeta.retorno });
  const precoEnviado = m.preco;
  const modo = E().config.imagemAviso || 'cartao';
  const p = mo.prod;
  const precoDe = Number(p.ult?.precoDe) || null;
  const lidoEm = new Date().toISOString();   // preço acabou de ser reconfirmado na loja
  enfileirarEnvio(pedido.jid, texto, {
    pedidoId: pedido.id,
    ...extraMeta,
    // A imagem é montada na hora de sair (com o preço confirmado); falhou, vai só o texto.
    imagem: modo === 'texto' || !p.imagem ? null : () => gerarImagemAviso({
      modo, imagemUrl: p.imagem, tipo, outraLoja: !!(p.loja && pedido.loja && p.loja !== pedido.loja),
      preco: m.preco, precoDe: precoDe && precoDe > m.preco ? precoDe : null, alvo: pedido.precoAlvo || null,
      loja: p.loja, lidoEm, cupom: mo.cupom || null,
    }),
    aoEnviar: () => {
      const em = new Date().toISOString();
      pedido.ultimoAvisoPreco = precoEnviado; pedido.ultimoAvisoEm = em;
      delete pedido.subiuDesdeAviso;
      pedido.avisos.push({ em, preco: precoEnviado, tipo, loja: mo.prod.loja, cupom: mo.cupom || null, manual: !!extraMeta.manual, ...(extraMeta.retorno ? { retorno: true } : {}) });
      if (pedido.avisos.length > 30) pedido.avisos = pedido.avisos.slice(-30);
      if (tipo === 'alvo' && !pedido.alvoAtingidoEm) pedido.alvoAtingidoEm = em;
      pedido.ultimaFalhaEnvio = null;
      E().envios.push({ jid: pedido.jid, dia: diaSP(), em, pedido: pedido.id, preco: precoEnviado, tipo, manual: !!extraMeta.manual });
      const corte = diaSP(Date.now() - 60 * MS_DIA);
      E().envios = E().envios.filter(e => e.dia >= corte);
      gravar();
      console.log('[AVISOS] Aviso ' + tipo + (extraMeta.manual ? ' (manual)' : '') + ' enviado — ' + pedido.id + ' a ' + brl(precoEnviado) + '.');
    },
    // Falha fica no pedido para o painel mostrar (06/11/2026: "Disparar agora" não dizia se saiu).
    aoFalhar: (e) => {
      pedido.ultimaFalhaEnvio = { em: new Date().toISOString(), erro: String(e?.message || e).slice(0, 160), manual: !!extraMeta.manual };
      gravar();
    },
  });
}

// Releitura recusada na montagem: só tenta de novo com preço/cupom diferente
// ou depois deste prazo.
const CONFERENCIA_REPETE_MIN = 60;
function baseConferencia(mo) { return (mo.prod?.asin || '') + '|' + arred(mo.preco) + '|' + (mo.cupom || ''); }

// Por que o aviso de um pedido ativo ainda não saiu (painel). null = nada a avisar.
function avisoPendente(pedido) {
  if (pedido.status !== 'ativo' || !pedido.jid || !pedido.precoInicial) return null;
  const prod = E().produtos[pedido.produto];
  if (!prod) return null;
  const mo = melhorOferta(prod);
  if (!mo) return null;
  const av = avaliarPedido(pedido, mo.preco);
  if (!av) return null;
  const cfg = E().config;
  let motivo = 'sai na próxima varredura';
  if (pedido.pausado) motivo = 'pedido pausado';
  else if (_filaEnvio.some(f => f.pedidoId === pedido.id)) motivo = 'na fila de envio';
  else if (!contaParaEnvio({ jid: pedido.jid })) motivo = 'número do Tico desta pessoa (' + ((donoDe(pedido.jid) || {}).conta || cfg.conta || '—') + ') desconectado';
  else if (!dentroDaJanela()) motivo = 'fora da janela (' + cfg.janelaIni + 'h–' + cfg.janelaFim + 'h)';
  else if (Date.now() - Date.parse(mo.prod.ult?.em || 0) > 8 * MS_H) motivo = 'leitura com mais de 8 h, aguardando nova leitura';
  else {
    const cf = pedido.conferencia;
    if (cf && cf.base === baseConferencia(mo)) {
      const hm = horaMinSP(cf.em);
      motivo = cf.preco
        ? 'conferido na loja às ' + hm + ': ' + brl(cf.preco) + (cf.precoCartao ? ' no Pix (' + brl(cf.precoCartao) + ' no cartão)' : '') + ', acima do desejado — nada enviado; confere de novo com leitura nova ou em até ' + CONFERENCIA_REPETE_MIN + ' min'
        : 'a loja não confirmou o preço às ' + hm + ' (' + cf.erro + ') — tenta de novo com leitura nova ou em até ' + CONFERENCIA_REPETE_MIN + ' min';
    } else motivo = 'sai na próxima varredura (de 10 em 10 min)';
  }
  return { tipo: av.tipo, preco: mo.preco, precoCartao: mo.precoCartao || null, loja: mo.prod.loja, cupom: mo.cupom || null, motivo,
           conferencia: pedido.conferencia && pedido.conferencia.base === baseConferencia(mo) ? pedido.conferencia : null };
}

// Botão "Disparar agora" do painel: relê o preço na loja e manda o aviso já,
// fora da janela e do limite diário (decisão do operador). Só manda se o
// preço caiu de verdade desde o pedido (ou chegou no alvo).
// Prévia (06/11/2026): mesma montagem do disparo, sem fila nem gravação —
// o painel mostra a mensagem antes de o operador confirmar.
export async function previaDisparoPedido(id) {
  return dispararPedidoAgora(id, { previa: true });
}
export async function dispararPedidoAgora(id, { previa = false } = {}) {
  const pedido = E().pedidos.find(x => x.id === id);
  if (!pedido) return { ok: false, erro: 'pedido não encontrado' };
  if (pedido.status !== 'ativo' || !pedido.jid) return { ok: false, erro: 'pedido não está ativo' };
  if (_filaEnvio.some(f => f.pedidoId === pedido.id)) return { ok: false, erro: 'já está na fila de envio' };
  const cfg = E().config;
  if (!contaParaEnvio({ jid: pedido.jid })) return { ok: false, erro: 'número do Tico desta pessoa (' + ((donoDe(pedido.jid) || {}).conta || cfg.conta || 'nenhum') + ') desconectado' };
  const prod = E().produtos[pedido.produto];
  if (!prod) return { ok: false, erro: 'produto sem link vinculado' };
  const mo = melhorOferta(prod);
  if (!mo) return { ok: false, erro: 'sem preço lido para este produto' };
  let m = null;
  try { m = await montarLink(mo.prod, mo.cupom); } catch (e) { return { ok: false, erro: 'falha ao montar o link: ' + e.message }; }
  if (!m?.link || !m.preco) {
    const motivo = m?.erro || (m?.link ? 'sem preço na montagem do link' : '');
    console.warn('[AVISOS] Disparo manual pedido ' + pedido.id + ' recusado: ' + (motivo || 'sem resposta'));
    return { ok: false, erro: 'a loja não confirmou o preço agora' + (motivo ? ' (' + motivo + ')' : '') };
  }
  const precoBruto = m.preco;
  m = { ...m, ...confirmarPrecos(mo, m.preco) };
  if (!mo.cupom && !previa) registrarLeitura(mo.prod, { preco: precoBruto, disponivel: true });
  // Mesma régua do aviso automático (alvo, queda parcial ou queda sem alvo), só
  // sem a trava do último aviso: preço que voltou a subir não dispara nada.
  const av = avaliarPedido({ ...pedido, ultimoAvisoPreco: null }, m.preco);
  const tipo = av?.tipo || null;
  if (!tipo) {
    if (!previa) { pedido.conferencia = { em: new Date().toISOString(), base: baseConferencia(mo), preco: m.preco, precoCartao: m.precoCartao || null, cupom: mo.cupom || null, erro: null }; gravar(); }
    const cfg2 = E().config;
    const regra = pedido.precoAlvo
      ? 'só sai com o preço em ' + brl(pedido.precoAlvo) + ' ou menos' + (cfg2.avisarQuedaParcial ? ' (ou ' + cfg2.quedaParcialPct + '% abaixo do pedido)' : '')
      : 'só sai com queda de ' + cfg2.quedaSemAlvoPct + '% contra o pedido';
    return { ok: false, naoEnviado: true, preco: m.preco, erro: 'nada enviado: o preço relido agora é ' + brl(m.preco) + ' e o aviso ' + regra + '.' };
  }
  const texto = textoDoAviso(pedido, m.preco, tipo, m.link, { loja: mo.prod.loja, cupom: mo.cupom, precoCartao: m.precoCartao || null, precoLojaPedida: precoDaLojaPedida(pedido, mo) });
  const modoImg = E().config.imagemAviso || 'cartao';
  const resp = { ok: true, tipo, preco: m.preco, loja: mo.prod.loja, cupom: mo.cupom || null, texto,
    imagem: modoImg === 'texto' ? null : (mo.prod.imagem || null), imagemModo: modoImg };
  if (previa) return { ...resp, previa: true };
  pedido.conferencia = null;
  enfileirarAviso(pedido, mo, m, tipo, { manual: true });
  gravar();
  console.log('[AVISOS] Disparo manual pedido ' + pedido.id + ' a ' + brl(m.preco) + ' (' + tipo + ').');
  return resp;
}

// Trava do card de alerta de cliente para os grupos (06/11/2026): antes de sair
// pelo /painel/aprovar, o preço é relido na loja com o mesmo cupom do card.
// Subiu mais de 3% ou a loja não confirmou = o card não sai.
export async function conferirPrecoCardAviso(chave, precoCard, cupom = null) {
  const p = E().produtos[chave];
  if (!p) return { ok: false, motivo: 'produto não está mais vigiado' };
  let m = null;
  try { m = await montarLink(p, cupom || null); } catch (e) { return { ok: false, motivo: e.message }; }
  if (!m?.preco) return { ok: false, motivo: 'a loja não confirmou o preço agora' + (m?.erro ? ' (' + m.erro + ')' : '') };
  if (!cupom) { registrarLeitura(p, { preco: m.preco, disponivel: true }); gravar(); }
  const base = Number(precoCard);
  const subiu = Number.isFinite(base) && base > 0 && (m.preco - base) / base > 0.03;
  return { ok: true, precoAgora: m.preco, subiu };
}

export async function varrerAvisos({ manual = false } = {}) {
  if (_varrendo) return { ok: false, erro: 'varredura em andamento' };
  const cfg = E().config;
  if (!cfg.ativo && !manual) return { ok: true, pulado: 'desligado' };
  _varrendo = true;
  const res = { lidos: 0, avisos: 0, expirados: 0, em: new Date().toISOString() };
  try {
    // 1. Validade.
    const agora = Date.now();
    for (const p of E().pedidos) {
      // Sem número de ativação no ar o prazo não corre: o cliente não teve como ativar.
      if (p.status === 'aguardando' && numeroDosAvisos() && Date.parse(p.expiraEm) < agora) { p.status = 'expirado'; p.motivoFim = 'não ativou no WhatsApp'; res.expirados++; }
      else if (p.status === 'ativo' && Date.parse(p.expiraEm) < agora) { p.status = 'encerrado'; p.motivoFim = 'validade de ' + cfg.validadeDias + ' dias'; res.expirados++; }
    }
    // 2. Leitura só no horário de leitura (config; padrão 7h–23h).
    const h = horaSP();
    if (manual || (h >= cfg.leituraIni && h < cfg.leituraFim)) {
      const devidos = devidosParaLeitura();
      if (devidos.length) res.lidos = await lerProdutos(devidos);
    }
    // 3. Avisos, só na janela e com a conta conectada.
    if (dentroDaJanela() && contasAptas().length) {
      const jaNaFila = new Set(_filaEnvio.filter(f => f.pedidoId).map(f => f.pedidoId));
      const paraGrupos = new Map();   // produto da loja → { item, cupom, tipo, clientes, preco, alvo }
      for (const pedido of E().pedidos) {
        if (pedido.status !== 'ativo' || !pedido.jid || pedido.pausado || jaNaFila.has(pedido.id)) continue;
        const prod = E().produtos[pedido.produto];
        if (!prod) continue;
        // Criado sem preço lido (anúncio que a loja não mostrou na hora): a
        // primeira leitura vira a referência das quedas.
        if (!pedido.precoInicial) {
          if (!prod.ult?.preco || !prod.ult.disponivel) continue;
          pedido.precoInicial = prod.ult.preco;
          if (pedido.precoAlvo && pedido.precoAlvo >= pedido.precoInicial) pedido.precoAlvo = null;
          continue;
        }
        // Menor preço entre a loja pedida e as equivalentes (com cupom do ML).
        const mo = melhorOferta(prod, { maxIdadeMs: 8 * MS_H });
        if (!mo) continue;
        marcarSubida(pedido, mo.preco, cfg);
        const av = avaliarPedido(pedido, mo.preco, cfg);
        if (!av) { pedido.conferencia = null; continue; }
        // Já relido e recusado com a mesma base (preço e cupom): não remonta a
        // cada 10 min — só com leitura nova ou depois de CONFERENCIA_REPETE_MIN.
        const cf = pedido.conferencia;
        if (cf && cf.base === baseConferencia(mo) && Date.now() - Date.parse(cf.em) < CONFERENCIA_REPETE_MIN * 60000) continue;
        // Confirma o preço na hora de montar o link (releitura da loja).
        let m = null;
        try { m = await montarLink(mo.prod, mo.cupom); } catch (e) { console.warn('[AVISOS] Montagem falhou (' + mo.prod.asin + '): ' + e.message); m = { erro: e.message }; }
        if (!m?.link || !m.preco) {
          console.warn('[AVISOS] Montagem recusou ' + mo.prod.asin + ' (pedido ' + pedido.id + '): ' + (m?.erro || 'sem preço'));
          pedido.conferencia = { em: new Date().toISOString(), base: baseConferencia(mo), preco: null, cupom: mo.cupom || null, erro: String(m?.erro || 'a loja não confirmou o preço').slice(0, 160) };
          continue;
        }
        const precoBruto = m.preco;
        m = { ...m, ...confirmarPrecos(mo, m.preco) };
        const conf = avaliarPedido(pedido, m.preco, cfg);
        if (!conf) {
          if (!mo.cupom) registrarLeitura(mo.prod, { preco: precoBruto, disponivel: true });
          // 06/11/2026 (pedido 3699): a conta juntava o preço lido às 14:28 com o
          // cupom conferido às 15:32 (R$ 403,80), mas na hora de mandar a loja já
          // estava acima do desejado. Fica gravado para o painel dizer isso em vez
          // de "sai na próxima varredura".
          pedido.conferencia = { em: new Date().toISOString(), base: baseConferencia(mo), preco: m.preco, precoCartao: m.precoCartao || null, cupom: mo.cupom || null, erro: null };
          // Cupom que a loja não confirmou: sai da conta deste produto até a
          // página ser conferida de novo (não repete a mesma recusa toda hora).
          if (mo.cupom && mo.prod.cupomMl && m.preco > mo.preco * 1.05) mo.prod.cupomMlRecusado = { em: mo.prod.cupomMl.em, cupom: mo.cupom, precoLoja: m.preco, recusadoEm: new Date().toISOString() };
          console.log('[AVISOS] Pedido ' + pedido.id + ': conta dava ' + brl(mo.preco) + ', loja relida a ' + brl(m.preco) + ' — acima do desejado, nada enviado.');
          continue;
        }
        pedido.conferencia = null;
        enfileirarAviso(pedido, mo, m, conf.tipo, conf.retorno ? { retorno: true } : {});
        res.avisos++;
        // Também para os grupos (card de revisão no bot), só alvo ou queda de verdade.
        if (conf.tipo === 'alvo' || conf.tipo === 'queda') {
          const g = paraGrupos.get(mo.prod.asin);
          if (g) { g.clientes++; if (conf.tipo === 'alvo') g.tipo = 'alvo'; }
          else paraGrupos.set(mo.prod.asin, { prod: mo.prod, cupom: mo.cupom || null, tipo: conf.tipo, clientes: 1, preco: m.preco, alvo: pedido.precoAlvo || null });
        }
      }
      for (const g of paraGrupos.values()) await cardParaGrupos(g, res);
      perguntasDeCompra(res);
    }
    gravar();
  } catch (e) {
    console.error('[AVISOS] Varredura: ' + e.message);
    res.erro = e.message;
  } finally {
    _varrendo = false;
    _ultimaVarredura = res;
  }
  return { ok: true, ...res };
}


// ── OUTRAS LOJAS E CUPOM DO ML (05/11/2026) ─────────────────────────────────
// O mesmo produto pode estar mais barato em outra loja, ou sair mais barato no
// ML com o cupom que o anúncio oferece. Tudo aqui roda em segundo plano (nunca
// na conversa): um trabalho a cada 15 min procura o produto nas outras lojas
// (Amazon e Shopee têm busca; o ML não deixa buscar, então só entra à mão pelo
// painel), confere com IA se é o MESMO produto e passa a vigiar o achado junto.
// O aviso sai pelo menor preço entre as lojas, com o link da loja mais barata.
// Cupom do ML: só o que está NA PÁGINA do anúncio e vigente na base (mesma
// regra do Catálogo — o sistema nunca escolhe cupom por conta própria).
const EQUIV_CONFIANCA_MIN = 85;
const EQUIV_REBUSCA_DIAS = 7;
const CUPOM_ML_RECHECA_H = 12;
let _ultimaBuscaEquiv = null;
const _errosBusca = {};
let _trabalhando = false;

// Cupom sem codigo da pagina do ML (06/11/2026, pedido 6281): campanha de
// resgate no proprio anuncio ("ITENS PARA CASA" 20%). Conta para o preco-alvo
// (decisao do Davi). Circula como 'pagina:<rotulo>' no lugar do codigo; a
// montagem do link recebe 'pagina' (so o cupom do anuncio, nunca um da base).
const PREFIXO_CUPOM_PAGINA = 'pagina:';
function ehCupomPagina(cupom) { return typeof cupom === 'string' && cupom.startsWith(PREFIXO_CUPOM_PAGINA); }
function cupomParaMontagem(cupom) { return ehCupomPagina(cupom) ? 'pagina' : cupom; }
function nomeDoCupom(cupom) { return ehCupomPagina(cupom) ? 'de ' + (cupom.slice(PREFIXO_CUPOM_PAGINA.length) || 'desconto') + ' do anúncio' : cupom; }
function cupomDoConferido(c) {
  if (!c || c.estado !== 'ok') return null;
  if (c.codigo) return c.codigo;
  return c.semCodigo ? PREFIXO_CUPOM_PAGINA + (c.rotulo || '') : null;
}

// 23/11/2026 (AV55, AV36, AV30): cupom "R$ 250 OFF sem código" com compra
// mínima acima do preço entrava na conta (R$ 312,90 → R$ 62,90; R$ 115 →
// R$ 0,01) e a releitura da loja recusava a cada hora. Cupom que tira mais de
// CUPOM_MAX_PCT do preço não conta, e cupom que a loja já recusou na releitura
// fica fora até a próxima conferência da página trazer outro.
const CUPOM_MAX_PCT = 0.6;
function cupomMlUtil(p) {
  const c = p?.cupomMl;
  if (!c) return null;
  // Cupom privado da conta do operador (R$ 10 OFF, campanha 14284851) gravado
  // antes da correcao de 27/12/2026: nao vale para o cliente — fica fora ate a
  // pagina ser relida.
  if (c.semCodigo && !c.codigo && !c.pct && Number(c.desconto) === 10 && Number(c.teto) === 10 && String(c.em || '') < '2026-12-27T12:30') return null;
  if (p.cupomMlRecusado && p.cupomMlRecusado.em === c.em) return null;
  return c;
}
function precoEfetivo(p, maxIdadeMs = Infinity) {
  if (!p?.ult?.preco || p.ult.disponivel === false) return null;
  if (Date.now() - Date.parse(p.ult.em) > maxIdadeMs) return null;
  const precoEtiqueta = p.ult.preco;
  const r = precoEfetivoBruto(p, cupomMlUtil(p));
  if (r && r.cupom && r.preco < precoEtiqueta * (1 - CUPOM_MAX_PCT)) return { preco: precoEtiqueta, cupom: null };
  return r;
}
function precoEfetivoBruto(p, c) {
  let preco = p.ult.preco, cupom = null;
  // Pix x cartao (06/11/2026, pedido 7653): a pagina do ML declara o preco no
  // cartao e o desconto do Pix. O aviso conta o menor (Pix) e mostra os dois.
  // So vale com a leitura da pagina fresca e o preco no cartao batendo (5%).
  const pix = c?.pix;
  if (pix?.pct > 0 && pix.precoCartao && c.em && Date.now() - Date.parse(c.em) < 24 * MS_H
      && Math.abs(preco - pix.precoCartao) / pix.precoCartao <= 0.05) {
    let cartao = preco;
    if (cupomDoConferido(c) && (c.pct > 0 || c.desconto > 0)) {
      const d = c.pct > 0 ? cartao * c.pct / 100 : c.desconto;
      const teto = c.teto || (c.pct > 0 ? null : c.desconto);
      cartao = arred(Math.max(0.01, cartao - (teto ? Math.min(d, teto) : d)));
      cupom = cupomDoConferido(c);
    }
    return { preco: arred(cartao * (1 - pix.pct / 100)), precoCartao: cartao, pixPct: pix.pct, cupom };
  }
  // O desconto foi lido para um preço; com o preço mudando mais de 5% ele
  // pode não valer igual — espera a próxima conferência.
  if (cupomDoConferido(c) && c.desconto > 0 && c.precoRef
      && Date.now() - Date.parse(c.em) < 24 * MS_H) {
    if (Math.abs(preco - c.precoRef) / c.precoRef <= 0.05) {
      // O desconto vale sobre o preco do ANUNCIO lido na pagina (precoRef), que
      // pode ser o do Pix e diferir do lido pela API (06/11/2026, pedido 5142:
      // API R$ 459, anuncio R$ 445,23, cupom -R$ 66,78 = R$ 378,45 na pagina;
      // o painel mostrava R$ 392,22 tirando o desconto dos R$ 459).
      preco = arred(Math.max(0.01, Math.min(preco, c.precoRef) - c.desconto)); cupom = cupomDoConferido(c);
    } else if (c.pct > 0) {
      // Cupom percentual: recalcula sobre o preco atual, respeitando o teto.
      const d = preco * c.pct / 100;
      preco = arred(Math.max(0.01, preco - (c.teto ? Math.min(d, c.teto) : d))); cupom = cupomDoConferido(c);
    }
  }
  return { preco, cupom };
}

function melhorOferta(prod, { maxIdadeMs = Infinity } = {}) {
  const cands = [prod];
  for (const eq of prod.equivalentes || []) {
    if (eq.ativo === false) continue;
    const q = E().produtos[eq.chave];
    if (q) cands.push(q);
  }
  let melhor = null;
  for (const q of cands) {
    const ef = precoEfetivo(q, maxIdadeMs);
    if (!ef) continue;
    if (!melhor || ef.preco < melhor.preco - 0.009) melhor = { prod: q, preco: ef.preco, cupom: ef.cupom, precoCartao: ef.precoCartao || null, pixPct: ef.pixPct || null };
  }
  return melhor;
}

function painelDoProduto(prod) {
  const mo = melhorOferta(prod);
  const ofertaPainel = q => ({
    chave: q.asin, loja: q.loja, titulo: q.titulo || '', url: q.url || '', imagem: q.imagem || null,
    preco: q.ult?.preco ?? null, disponivel: q.ult ? q.ult.disponivel !== false : null, lidoEm: q.lidoEm || null,
    falha: q.falhas ? q.falhaMotivo : null,
    cupomMl: q.loja === 'Mercado Livre' ? (q.cupomMl || null) : undefined,
  });
  return {
    ...ofertaPainel(prod),
    melhor: mo ? { chave: mo.prod.asin, loja: mo.prod.loja, preco: mo.preco, cupom: mo.cupom || null, precoCartao: mo.precoCartao, pixPct: mo.pixPct } : null,
    equivalentes: (prod.equivalentes || []).map(eq => {
      const q = E().produtos[eq.chave] || { asin: eq.chave, loja: eq.loja, titulo: eq.titulo };
      return { ...ofertaPainel(q), confianca: eq.confianca ?? null, origem: eq.origem, motivo: eq.motivo || '',
               ativo: eq.ativo !== false, em: eq.em, removidoEm: eq.removidoEm || null };
    }),
    busca: prod.equivBusca || null,
    cardGrupo: (() => { const qs = [prod, ...(prod.equivalentes || []).map(e => E().produtos[e.chave]).filter(Boolean)].map(q => q.cardGrupo).filter(Boolean);
                         return qs.sort((a, b) => String(b.em).localeCompare(String(a.em)))[0] || null; })(),
  };
}

// ── Cupom do ML ──
function codigosMlVigentes() {
  try {
    return listarCuponsBase().filter(r => r.loja === 'Mercado Livre' && cupomVigente(r) && r.codigo).map(r => String(r.codigo).toUpperCase()).sort();
  } catch (e) { return []; }
}

function marcarCuponsNovosMl() {
  const atuais = codigosMlVigentes();
  const vistos = new Set(E().cuponsMlVistos || []);
  const novos = atuais.filter(c => !vistos.has(c));
  E().cuponsMlVistos = atuais;
  if (novos.length && vistos.size) {
    for (const p of Object.values(E().produtos)) if (p.loja === 'Mercado Livre') p.cupomMlRechecar = true;
    console.log('[AVISOS] Cupom novo do ML na base (' + novos.slice(0, 5).join(', ') + '): reconferindo os produtos dos alertas.');
  }
  return novos.length;
}

function precisaConferirCupom(p) {
  if (p.loja !== 'Mercado Livre' || !p.url || !p.ult?.preco) return false;
  if (p.cupomMlTentativaEm && Date.now() - Date.parse(p.cupomMlTentativaEm) < MS_H) return false;
  const c = p.cupomMl;
  if (!c) return true;
  // Cupom novo do ML na base (25/11/2026): reconfere no máximo 1× a cada
  // CUPOM_ML_NOVO_MIN_H por produto. Na Black Friday entravam cupons ~15×/dia
  // e cada produto do ML com alerta era reaberto quase de hora em hora.
  if (p.cupomMlRechecar && Date.now() - Date.parse(c.em) >= CUPOM_ML_NOVO_MIN_H * MS_H) return true;
  if (Date.now() - Date.parse(c.em) >= CUPOM_ML_RECHECA_H * MS_H) return true;
  return c.precoRef && Math.abs(p.ult.preco - c.precoRef) / c.precoRef > 0.05;
}

const CUPOM_ML_NOVO_MIN_H = Number(process.env.AVISOS_CUPOM_NOVO_MIN_H || 3);
async function conferirCupomMl(p, { manual = false } = {}) {
  p.cupomMlTentativaEm = new Date().toISOString();
  let r = null;
  try { r = await cupomDaPaginaParaCatalogoMl(p.url, p.ult?.preco || null, { motivo: manual ? 'manual' : 'avisos', aceitarSemCodigo: true }); } catch (e) { r = { estado: 'indisponivel', motivo: e.message }; }
  if (r?.titulo) aplicarTituloLido(p, r.titulo);
  if (!r || r.estado === 'indisponivel') return r;   // fica o que já havia; tenta de novo em 1 h
  p.cupomMl = { estado: r.estado, codigo: r.codigo || null, desconto: r.desconto ? arred(r.desconto) : null,
                precoRef: r.preco ? arred(r.preco) : (p.ult?.preco || null),
                precoFinal: r.precoFinal ? arred(r.precoFinal) : null, pct: r.pct || null, teto: r.teto || null,
                pix: r.pix?.pct > 0 && r.pix.precoCartao ? { pct: r.pix.pct, precoCartao: arred(r.pix.precoCartao) } : null,
                semCodigo: !!r.semCodigo, rotulo: r.rotulo || null, segmentado: !!r.segmentado,
                alternativa: r.alternativa || null,
                em: new Date().toISOString() };
  p.cupomMlRechecar = false;
  if (r.estado === 'ok') console.log('[AVISOS] Cupom ' + (r.codigo || ((r.rotulo || '') + ' sem codigo')) + ' vale para ' + p.asin + ' (−' + brl(r.desconto) + ').');
  return r;
}

// ── Mesmo produto em outras lojas ──
function termoDeBusca(titulo) {
  return String(titulo || '')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/[^\p{L}\p{N}\s.,-]/gu, ' ')
    .split(/\s+/).filter(Boolean).slice(0, 10).join(' ');
}

async function candidatosNaLoja(loja, termo) {
  if (loja === 'Amazon') {
    const brutos = await buscarAmazonPorTermo(termo, 10);
    return brutos.map(b => { try { return normalizarAmazon(b); } catch (e) { return null; } }).filter(x => x && x.asin && x.preco > 0)
      .map(x => ({ loja, item: { asin: x.asin, loja, url: 'https://www.amazon.com.br/dp/' + x.asin, nome: x.titulo },
                   leitura: { preco: x.preco, precoDe: x.precoDe, disponivel: x.disponivel !== false, titulo: x.titulo, imagem: x.imagemUrl || null } }));
  }
  if (loja === 'Shopee') {
    if (!credenciaisShopeeOk()) return [];
    const nodes = await buscarShopeePorTermo(termo, 10);
    return nodes.map(n => { const x = normalizarShopee(n); return { n, x }; }).filter(({ x }) => x.preco > 0)
      .map(({ n, x }) => ({ loja, item: { asin: 'SHOPEE-' + n.shopId + '-' + n.itemId, loja, shopId: String(n.shopId), itemId: String(n.itemId), url: n.productLink || n.offerLink || '', nome: x.titulo },
                             leitura: { preco: x.preco, precoDe: x.precoDe, disponivel: true, titulo: x.titulo, imagem: x.imagemUrl || null } }));
  }
  if (loja === 'Mercado Livre') {
    // Busca pela extensão (07/11/2026): a API do ML não busca por termo.
    const r = await buscarMlPorTermo(termo, { max: 10 });
    if (r.estado === 'bloqueada') pausarBuscaMl('o ML pediu verificação');
    if (r.estado !== 'ok') { const e = new Error(r.motivo || r.estado); e.adiar = true; throw e; }
    contarBuscaMl();
    return r.itens.map(x => ({ loja, item: { asin: x.id, loja, url: x.url, nome: x.titulo },
      leitura: { preco: x.preco, precoDe: x.precoDe, disponivel: true, titulo: x.titulo, imagem: x.imagem || null, pix: !!x.pix } }));
  }
  return [];
}

// Freios da busca no ML (07/11/2026): a página de busca abre no mesmo Chrome
// que lê as páginas de produto dos disparos — uma tela de verificação ali para
// tudo. Teto diário de buscas e pausa de 6 h depois de qualquer verificação.
const BUSCA_ML_TETO_DIA = Number(process.env.AVISOS_BUSCA_ML_TETO || 30);
const BUSCA_ML_PAUSA_H = 6;
function estadoBuscaMl() {
  const s = E().buscaMl = E().buscaMl || {};
  if (s.dia !== diaSP()) { s.dia = diaSP(); s.hoje = 0; }
  return s;
}
function contarBuscaMl() { const s = estadoBuscaMl(); s.hoje++; s.ultimaEm = new Date().toISOString(); }
function pausarBuscaMl(motivo) {
  const s = estadoBuscaMl();
  s.pausadaAte = new Date(Date.now() + BUSCA_ML_PAUSA_H * MS_H).toISOString(); s.motivoPausa = motivo;
  console.warn('[AVISOS] Busca no ML pausada por ' + BUSCA_ML_PAUSA_H + ' h: ' + motivo);
}
// Verificação resolvida na leitura de páginas (16/11/2026, decisão do Davi):
// a pausa de 6 h da busca termina junto, sem esperar o prazo.
export function retomarBuscaMlAposVerificacao() {
  const s = estadoBuscaMl();
  if (!s.pausadaAte || Date.parse(s.pausadaAte) <= Date.now()) return false;
  s.pausadaAte = null; s.motivoPausa = null;
  gravar();
  console.log('[AVISOS] Busca no ML retomada: verificação resolvida na extensão.');
  return true;
}
function buscaMlTravada() {
  if (process.env.AVISOS_BUSCA_ML === '0') return 'desligada';
  const s = estadoBuscaMl();
  if (s.pausadaAte && Date.parse(s.pausadaAte) > Date.now()) return 'pausada até ' + new Date(s.pausadaAte).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' }) + ' (' + (s.motivoPausa || 'verificação') + ')';
  if (s.hoje >= BUSCA_ML_TETO_DIA) return 'teto de ' + BUSCA_ML_TETO_DIA + ' buscas do dia';
  return null;
}

const IA_EQUIV = `Você compara anúncios de lojas online brasileiras. Recebe o PRODUTO ORIGINAL e uma lista numerada de CANDIDATOS de outras lojas. Diga quais candidatos são EXATAMENTE o mesmo produto: mesma marca, mesmo modelo/linha, mesma versão (tamanho, capacidade, volume, voltagem, cor quando faz diferença) e mesma quantidade de unidades no pacote. NÃO é o mesmo: kit ou pack com quantidade diferente, acessório, refil, capa, peça, modelo parecido ou de outra geração, produto genérico "compatível". Na dúvida, deixe de fora.
Responda só com JSON, sem texto fora dele: {"iguais":[{"i":<número do candidato>,"confianca":<0 a 100>,"motivo":"<até 12 palavras>"}]}. Liste só os que você acha iguais com confiança de 70 ou mais.`;

export async function buscarEquivalentesDe(prod, { manual = false } = {}) {
  const busca = { em: new Date().toISOString(), termo: termoDeBusca(prod.titulo), lojas: {}, achados: 0 };
  prod.equivBusca = busca;
  prod.equivalentes = Array.isArray(prod.equivalentes) ? prod.equivalentes : [];
  if (!busca.termo || !_deps.ia) { busca.erro = !busca.termo ? 'produto sem título' : 'IA indisponível'; return busca; }
  const lojas = ['Amazon', 'Shopee', 'Mercado Livre'].filter(l => l !== prod.loja);
  const cands = [];
  for (const loja of lojas) {
    // Loja com link escolhido à mão no painel fica como está.
    if (prod.equivalentes.some(eq => eq.loja === loja && eq.origem === 'manual' && eq.ativo !== false)) { busca.lojas[loja] = 'manual'; continue; }
    if (loja === 'Mercado Livre') {
      const trava = buscaMlTravada();
      if (trava) { busca.lojas[loja] = 'adiada: ' + trava; busca.mlPendente = true; continue; }
    }
    try {
      const lista = (await candidatosNaLoja(loja, busca.termo))
        .filter(c => c.item.asin !== prod.asin && !prod.equivalentes.some(eq => eq.chave === c.item.asin && eq.ativo === false))
        .slice(0, 8);
      busca.lojas[loja] = lista.length + ' candidato(s)';
      cands.push(...lista);
      delete _errosBusca[loja];
    } catch (e) {
      if (e.adiar) { busca.lojas[loja] = 'adiada: ' + String(e.message || e).slice(0, 140); busca.mlPendente = true; continue; }
      busca.lojas[loja] = 'erro: ' + String(e.message || e).slice(0, 140);
      _errosBusca[loja] = { em: busca.em, erro: busca.lojas[loja] };
      console.warn('[AVISOS] Busca na ' + loja + ' falhou: ' + e.message);
    }
  }
  if (!cands.length) { gravar(); return busca; }
  const texto = 'PRODUTO ORIGINAL (' + prod.loja + '): ' + prod.titulo + (prod.ult?.preco ? ' — ' + brl(prod.ult.preco) : '')
    + '\n\nCANDIDATOS:\n' + cands.map((c, i) => (i + 1) + '. [' + c.loja + '] ' + String(c.leitura.titulo || '').slice(0, 220) + ' — ' + brl(c.leitura.preco) + (c.leitura.pix ? ' no Pix' : '')).join('\n');
  let r = null;
  try { r = await _deps.ia(IA_EQUIV, texto, 600, 'claude-sonnet-4-6'); } catch (e) { busca.erro = 'IA: ' + e.message; }
  const iguais = Array.isArray(r?.iguais) ? r.iguais : [];
  const ref = prod.ult?.preco || null;
  const porLoja = {};
  for (const g of iguais) {
    const c = cands[Number(g.i) - 1];
    const conf = Number(g.confianca) || 0;
    if (!c || conf < EQUIV_CONFIANCA_MIN) continue;
    // Preço muito fora (metade ou o dobro) costuma ser outra versão ou kit.
    if (ref && (c.leitura.preco < ref * 0.5 || c.leitura.preco > ref * 2)) continue;
    const atual = porLoja[c.loja];
    if (!atual || conf > atual.conf || (conf === atual.conf && c.leitura.preco < atual.c.leitura.preco)) porLoja[c.loja] = { c, conf, motivo: String(g.motivo || '').slice(0, 120) };
  }
  for (const [loja, { c, conf, motivo }] of Object.entries(porLoja)) {
    // ML: o preço da busca pode ser o do Pix; a leitura de sempre dá o preço
    // que os avisos usam (cai no da busca se a leitura falhar).
    let leitura = c.leitura;
    if (loja === 'Mercado Livre') {
      try { const l = await lerPrecoProduto(c.item); if (l?.preco > 0) leitura = { ...c.leitura, preco: l.preco, precoDe: l.precoDe || c.leitura.precoDe, disponivel: l.disponivel !== false }; }
      catch (e) { console.warn('[AVISOS] Equivalente ML ' + c.item.asin + ' sem leitura (fica o preço da busca): ' + e.message); }
      delete leitura.pix;
    }
    const q = guardarProduto(c.item, leitura);
    // Troca o automático anterior da mesma loja; o manual nunca é trocado.
    prod.equivalentes = prod.equivalentes.filter(eq => !(eq.loja === loja && eq.origem === 'auto' && eq.ativo !== false && eq.chave !== q.asin));
    const ja = prod.equivalentes.find(eq => eq.chave === q.asin);
    if (ja) { ja.confianca = conf; ja.motivo = motivo; ja.em = busca.em; }
    else prod.equivalentes.push({ chave: q.asin, loja, origem: 'auto', confianca: conf, motivo, titulo: q.titulo, em: busca.em, ativo: true });
    busca.achados++;
  }
  console.log('[AVISOS] Outras lojas de ' + prod.asin + ': ' + busca.achados + ' equivalente(s) (' + cands.length + ' candidato(s)).');
  gravar();
  return busca;
}

function precisaBuscarEquiv(p) {
  if (!p.titulo) return false;
  const b = p.equivBusca;
  if (!b) return true;
  // ML adiado (extensão offline, verificação, teto) ou nunca tentado (busca
  // anterior a 07/11/2026): tenta de novo depois de 3 h.
  if (p.loja !== 'Mercado Livre' && (b.mlPendente || !b.lojas?.['Mercado Livre'])
      && Date.now() - Date.parse(b.em) >= 3 * MS_H) return true;
  return Date.now() - Date.parse(b.em) >= EQUIV_REBUSCA_DIAS * MS_DIA;
}

export async function trabalhoOutrasLojas() {
  if (_trabalhando) return { ok: false, erro: 'em andamento' };
  const h = horaSP();
  if (h < 8 || h >= 23) return { ok: true, pulado: 'fora do horário' };
  _trabalhando = true;
  const res = { em: new Date().toISOString(), buscas: 0, cupons: 0 };
  try {
    // 1. Mesmo produto em outras lojas: 2 por rodada, os nunca buscados primeiro.
    const fila = produtosBase().filter(precisaBuscarEquiv)
      .sort((a, b) => (a.equivBusca ? Date.parse(a.equivBusca.em) : 0) - (b.equivBusca ? Date.parse(b.equivBusca.em) : 0));
    for (const p of fila.slice(0, 2)) { await buscarEquivalentesDe(p); res.buscas++; }
    // 2. Cupom da página do ML (pela extensão, uma página por vez).
    res.cuponsNovos = marcarCuponsNovosMl();
    const ml = produtosVigiados().filter(precisaConferirCupom);
    for (const p of ml.slice(0, 4)) { const r = await conferirCupomMl(p); res.cupons++; if (r?.estado === 'ok') res.cuponsOk = (res.cuponsOk || 0) + 1; }
    gravar();
  } finally {
    _trabalhando = false;
    _ultimaBuscaEquiv = res;
  }
  // Cupom achado pode pôr um pedido no preço: avalia já, sem esperar a
  // próxima varredura (06/11/2026, pedido 3699).
  if (res.cuponsOk || res.buscas) varrerAvisos().catch(() => {});
  return { ok: true, ...res };
}

// Painel: remover / trocar / adicionar link de outra loja, ou buscar de novo.
export async function acaoEquivalente({ produto, acao, chave, url } = {}) {
  const prod = E().produtos[produto];
  if (!prod) return { ok: false, erro: 'produto não encontrado' };
  prod.equivalentes = Array.isArray(prod.equivalentes) ? prod.equivalentes : [];
  if (acao === 'buscar') {
    const b = await buscarEquivalentesDe(prod, { manual: true });
    return { ok: true, busca: b, produto: painelDoProduto(prod) };
  }
  if (acao === 'cupom') {
    const alvo = chave ? E().produtos[chave] : prod;
    if (!alvo || alvo.loja !== 'Mercado Livre') return { ok: false, erro: 'só produtos do Mercado Livre têm cupom de página' };
    const r = await conferirCupomMl(alvo, { manual: true }); gravar();
    return { ok: true, cupom: r, produto: painelDoProduto(prod) };
  }
  if (acao === 'remover' || acao === 'trocar') {
    const eq = prod.equivalentes.find(e => e.chave === chave && e.ativo !== false);
    if (!eq) return { ok: false, erro: 'link não encontrado' };
    // Fica na lista como removido: a busca automática não traz de volta.
    eq.ativo = false; eq.removidoEm = new Date().toISOString();
    if (acao === 'remover') { gravar(); return { ok: true, produto: painelDoProduto(prod) }; }
  }
  if (acao === 'trocar' || acao === 'adicionar') {
    const r = await resolverLink(url);
    if (!r || r.erro) { gravar(); return { ok: false, erro: r?.erro || 'não consegui ler o link' }; }
    if (r.item.asin === prod.asin) return { ok: false, erro: 'esse link é o próprio produto do pedido' };
    const q = guardarProduto(r.item, r.leitura);
    // Um link manual por loja: o anterior dessa loja sai.
    for (const e of prod.equivalentes) if (e.loja === q.loja && e.ativo !== false && e.chave !== q.asin) { e.ativo = false; e.removidoEm = new Date().toISOString(); }
    const ja = prod.equivalentes.find(e => e.chave === q.asin);
    if (ja) Object.assign(ja, { ativo: true, removidoEm: null, origem: 'manual', confianca: 100, em: new Date().toISOString() });
    else prod.equivalentes.push({ chave: q.asin, loja: q.loja, origem: 'manual', confianca: 100, titulo: q.titulo, em: new Date().toISOString(), ativo: true });
    gravar();
    return { ok: true, produto: painelDoProduto(prod) };
  }
  return { ok: false, erro: 'ação inválida' };
}

// ── Card para os grupos (05/11/2026) ──
// Link só no privado, com poucos cliques, arrisca a comissão; a mesma oferta
// vira card no @ticopromosbot (marcado como alerta de cliente) para o operador
// mandar também aos grupos. Um card por produto a cada 24 h, salvo nova queda de 3%.
async function cardParaGrupos(g, res) {
  if (!_deps.cardGrupos || E().config.cardGrupos === false) return;
  const p = g.prod;
  const ult = p.cardGrupo;
  if (ult && Date.now() - Date.parse(ult.em) < 24 * MS_H && !(g.preco < ult.preco * 0.97)) return;
  try {
    const r = await _deps.cardGrupos({ item: itemDoProduto(p), cupom: cupomParaMontagem(g.cupom), tipo: g.tipo, clientes: g.clientes, precoAviso: g.preco, alvo: g.alvo });
    if (r?.ok) { p.cardGrupo = { em: new Date().toISOString(), preco: g.preco, id: r.id }; res.cards = (res.cards || 0) + 1; }
    else if (r?.jaEnviado || r?.duplicado) p.cardGrupo = { em: new Date().toISOString(), preco: g.preco, pulado: r.jaEnviado ? 'já enviado nos grupos em 15 dias' : 'card pendente' };
    else console.warn('[AVISOS] Card para os grupos não criado (' + p.asin + '): ' + (r?.erro || '?'));
  } catch (e) { console.warn('[AVISOS] Card para os grupos falhou (' + p.asin + '): ' + e.message); }
}

// ── Painel ───────────────────────────────────────────────────────────────────
export function estadoAvisos() {
  const st = E();
  const porStatus = {};
  for (const p of st.pedidos) porStatus[p.status] = (porStatus[p.status] || 0) + 1;
  const hoje = diaSP();
  const ultimaPorJid = new Map();
  for (const m of st.mensagens) ultimaPorJid.set(m.jid, { de: m.de, em: m.em });
  return {
    ok: true,
    config: st.config,
    numero: numeroDosAvisos(),
    contaConectada: contasAptas().length > 0,
    rodizio: estadoRodizio(),
    contasDisponiveis: (_deps.listarContas?.() || []).sort((a, b) => a.apelido.localeCompare(b.apelido, 'pt-BR')),
    resumo: {
      porStatus,
      contatos: st.contatos.filter(c => !c.saiuEm).length,
      produtos: produtosVigiados().length,
      avisosHoje: st.envios.filter(e => e.dia === hoje).length,
      avisos7d: st.envios.filter(e => e.dia >= diaSP(Date.now() - 7 * MS_DIA)).length,
      filaEnvio: _filaEnvio.length,
      compra: (() => {
        const avisados = st.pedidos.filter(p => (p.avisos || []).length > 0);
        const perguntas = st.pedidos.filter(p => p.perguntaCompra).length;
        const comprou = st.pedidos.filter(p => p.status === 'comprado').length;
        const naoComprou = st.pedidos.filter(p => p.respostaCompra?.resposta === 'nao_comprou' && p.status !== 'comprado').length;
        return { avisados: avisados.length, perguntas, comprou, naoComprou,
          taxa: avisados.length ? Math.round(comprou / avisados.length * 1000) / 10 : null };
      })(),
    },
    ultimaVarredura: _ultimaVarredura,
    pedidos: st.pedidos.slice().reverse().slice(0, 500).map(p => {
      const prod = st.produtos[p.produto] || {};
      const um = p.jid ? ultimaPorJid.get(p.jid) : null;
      return {
        id: p.id, codigo: p.codigo, nome: p.nome, telefone: mascarar(p.telefone),
        status: p.status, pausado: !!p.pausado, loja: p.loja, titulo: p.titulo, url: prod.url || '',
        precoInicial: p.precoInicial, precoAlvo: p.precoAlvo,
        precoAtual: prod.ult?.preco ?? null, lidoEm: prod.lidoEm || null, falhaMotivo: prod.falhas ? prod.falhaMotivo : null,
        criadoEm: p.criadoEm, ativadoEm: p.ativadoEm, expiraEm: p.expiraEm,
        avisos: p.avisos.length, ultimoAvisoEm: p.ultimoAvisoEm, ultimoAvisoPreco: p.ultimoAvisoPreco,
        alvoAtingidoEm: p.alvoAtingidoEm || null, motivoFim: p.motivoFim || null,
        compradoEm: p.compradoEm || null, respostaCompra: p.respostaCompra || null,
        perguntaCompraEm: p.perguntaCompra?.em || null, perguntaCompraRespondida: !!p.perguntaCompra?.respondidaEm,
        porNome: !!p.porNome, linkInformado: p.linkInformado || null, textoOriginal: p.textoOriginal || null,
        produto: p.produto || null,
        avisoPendente: avisoPendente(p),
        // Situação do envio deste pedido (para o painel acompanhar o "Disparar agora").
        naFila: (() => { const i = _filaEnvio.findIndex(f => f.pedidoId === p.id); return i < 0 ? null : { posicao: i + 1, total: _filaEnvio.length }; })(),
        contaAvisosConectada: !!(p.jid ? contaParaEnvio({ jid: p.jid }) : contasAptas().length),
        contaTico: p.jid ? ((donoDe(p.jid) || {}).conta || st.config.conta || null) : null,
        ultimaFalhaEnvio: p.ultimaFalhaEnvio || null,
        ultimaMensagem: um || null,
        atendimentoAte: p.jid && st.atendimentos[p.jid] && Date.parse(st.atendimentos[p.jid]) > Date.now() ? st.atendimentos[p.jid] : null,
      };
    }),
    produtos: Object.fromEntries(produtosBase().map(prod => [prod.asin, painelDoProduto(prod)])),
    buscaOutrasLojas: { ultima: _ultimaBuscaEquiv, erros: _errosBusca, mercadoLivre: { ...estadoBuscaMl(), teto: BUSCA_ML_TETO_DIA, travada: buscaMlTravada() } },
  };
}

export function salvarConfigAvisos(parcial = {}) {
  const c = E().config;
  const num = (v, min, max, padrao) => { const n = Number(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : padrao; };
  if ('ativo' in parcial) c.ativo = !!parcial.ativo;
  if ('conta' in parcial) {
    const antes = c.conta;
    c.conta = String(parcial.conta || '').trim();
    // Número entrando no ar agora: quem pediu antes ganha o prazo inteiro para ativar.
    if (!antes && c.conta) {
      const prazo = new Date(Date.now() + c.ativacaoDias * MS_DIA).toISOString();
      for (const p of E().pedidos) if (p.status === 'aguardando') p.expiraEm = prazo;
    }
  }
  if ('contas' in parcial) {
    const l = Array.isArray(parcial.contas) ? parcial.contas : String(parcial.contas || '').split(',');
    c.contas = [...new Set(l.map(s => String(s || '').trim().toLowerCase()).filter(s => /^[a-z0-9_-]{2,24}$/.test(s) && s !== 'principal'))];
  }
  if ('tetoNovasHora' in parcial) c.tetoNovasHora = Math.round(num(parcial.tetoNovasHora, 0, 500, c.tetoNovasHora));
  if ('reatribuirAposH' in parcial) c.reatribuirAposH = num(parcial.reatribuirAposH, 0, 720, c.reatribuirAposH);
  if ('numeroPublico' in parcial) c.numeroPublico = normalizarTelefone(parcial.numeroPublico) || '';
  if ('limitePorCliente' in parcial) c.limitePorCliente = Math.round(num(parcial.limitePorCliente, 1, 50, c.limitePorCliente));
  if ('janelaIni' in parcial) c.janelaIni = Math.round(num(parcial.janelaIni, 0, 23, c.janelaIni));
  if ('janelaFim' in parcial) c.janelaFim = Math.round(num(parcial.janelaFim, 1, 24, c.janelaFim));
  if ('avisosPorDia' in parcial) c.avisosPorDia = Math.round(num(parcial.avisosPorDia, 1, 10, c.avisosPorDia));
  if ('ativacaoDias' in parcial) c.ativacaoDias = Math.round(num(parcial.ativacaoDias, 1, 60, c.ativacaoDias));
  if ('validadeDias' in parcial) c.validadeDias = Math.round(num(parcial.validadeDias, 7, 365, c.validadeDias));
  if ('quedaSemAlvoPct' in parcial) c.quedaSemAlvoPct = num(parcial.quedaSemAlvoPct, 1, 80, c.quedaSemAlvoPct);
  if ('quedaParcialPct' in parcial) c.quedaParcialPct = num(parcial.quedaParcialPct, 1, 80, c.quedaParcialPct);
  if ('avisarQuedaParcial' in parcial) c.avisarQuedaParcial = !!parcial.avisarQuedaParcial;
  if ('cardGrupos' in parcial) c.cardGrupos = !!parcial.cardGrupos;
  if ('perguntaCompra' in parcial) c.perguntaCompra = !!parcial.perguntaCompra;
  if ('perguntaCompraHoras' in parcial) c.perguntaCompraHoras = num(parcial.perguntaCompraHoras, 1, 48, c.perguntaCompraHoras);
  if ('imagemAviso' in parcial && ['cartao', 'foto', 'texto'].includes(parcial.imagemAviso)) c.imagemAviso = parcial.imagemAviso;
  if ('novaQuedaPct' in parcial) c.novaQuedaPct = num(parcial.novaQuedaPct, 0, 50, c.novaQuedaPct);
  if (c.janelaFim <= c.janelaIni) c.janelaFim = Math.min(24, c.janelaIni + 1);
  if ('leituraIni' in parcial) c.leituraIni = Math.round(num(parcial.leituraIni, 0, 23, c.leituraIni));
  if ('leituraFim' in parcial) c.leituraFim = Math.round(num(parcial.leituraFim, 1, 24, c.leituraFim));
  if (c.leituraFim <= c.leituraIni) c.leituraFim = Math.min(24, c.leituraIni + 1);
  if (parcial.intervaloHoras && typeof parcial.intervaloHoras === 'object') {
    const ih = { ...c.intervaloHoras };
    for (const loja of ['Amazon', 'Mercado Livre', 'Shopee']) {
      if (loja in parcial.intervaloHoras) ih[loja] = num(parcial.intervaloHoras[loja], 1, 24, ih[loja]);
    }
    c.intervaloHoras = ih;
  }
  gravar();
  if (_filaEnvio.length) processarFila();
  return c;
}

export function acaoPedido(id, acao) {
  const p = E().pedidos.find(x => x.id === id);
  if (!p) return { ok: false, erro: 'pedido não encontrado' };
  if (acao === 'pausar') p.pausado = true;
  else if (acao === 'retomar') p.pausado = false;
  else if (acao === 'remover') { p.status = 'removido'; p.motivoFim = 'removido no painel'; p.removidoEm = new Date().toISOString(); }
  else if (acao === 'comprado') {
    const agora = new Date().toISOString();
    p.status = 'comprado'; p.compradoEm = agora; p.motivoFim = 'marcado como comprado no painel';
    p.respostaCompra = { em: agora, resposta: 'comprou', via: 'painel', precoUltimoAviso: p.ultimoAvisoPreco || null };
  }
  else return { ok: false, erro: 'ação inválida' };
  gravar();
  return { ok: true, status: p.status, pausado: !!p.pausado };
}

// ── Início ───────────────────────────────────────────────────────────────────
export function iniciarAvisosPreco(deps) {
  _deps = deps || {};
  carregarAvisosPreco();
  // A cada 10 min: cada produto só é relido quando vence o intervalo da loja.
  setInterval(() => { varrerAvisos().catch(() => {}); }, 10 * 60000);
  setTimeout(() => { varrerAvisos().catch(() => {}); }, 4 * 60000);
  // Outras lojas + cupom do ML: em segundo plano, separado da conversa.
  setInterval(() => { trabalhoOutrasLojas().catch(e => console.warn('[AVISOS] Outras lojas: ' + e.message)); }, 15 * 60000);
  setTimeout(() => { trabalhoOutrasLojas().catch(() => {}); }, 7 * 60000);
  // Fila parada por conta desconectada: tenta de novo a cada 2 min.
  setInterval(() => { if (_filaEnvio.length) processarFila(); }, 2 * 60000);
  console.log('[AVISOS] Avisos de preço inicializados (' + E().pedidos.filter(p => p.status === 'ativo').length + ' pedido(s) ativo(s)).');
}
