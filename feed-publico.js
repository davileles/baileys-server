// ═══════════════════════════════════════════════════════════════════════════
// feed-publico.js — vitrine publica das ofertas e cupons que sairam no grupo.
//
// O site publico (ticapromos.com.br) e estatico: nao consulta o Railway, le
// dois JSON servidos pelo GitHub Pages. Este modulo e quem mantem esses dois
// arquivos atualizados no repositorio publico.
//
//   sessao/publicadas.json   estado local — historico do que foi enviado
//   <repo publico>/dados/feed.json     ofertas de marketplace enviadas
//   <repo publico>/dados/cupons.json   cupons vigentes da base
//
// Por que repositorio publico e nao endpoint: o site fica de pe mesmo com o
// Baileys fora, nao gasta banda do Railway e o CDN do Pages absorve o trafego.
// O Pages responde com Access-Control-Allow-Origin: *, entao qualquer dominio
// consome os dois arquivos.
//
// Variaveis no Railway (todas opcionais — os padroes ja valem):
//   GITHUB_TOKEN          mesmo PAT do sync-github.js
//   GITHUB_REPO_PUBLICO   padrao davileles/tica-site
//                         Aceita LISTA separada por virgula. Repos em
//                         REPOS_APOSENTADOS sao ignorados mesmo que a variavel
//                         ainda os cite: o tsp-site (tudosobrepromos.com, nao
//                         renovado) virou so redirect em out/2026.
//   TSP_LINK_GRUPO        padrao https://ir.ticapromos.com.br/geral
// ═══════════════════════════════════════════════════════════════════════════

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { listarCuponsBase, cupomGeralDisponivel } from './radar-amazon.js';

const SESSAO_DIR = './sessao';
const ARQ_LOCAL  = SESSAO_DIR + '/publicadas.json';

// Retencao do feed. Oferta de marketplace envelhece rapido: preco muda, estoque
// acaba. Sete dias e o limite em que ainda vale mostrar, e o teto por quantidade
// impede que um dia de pico deixe a pagina pesada no celular.
// O teto era 120 e, com o volume de out/2026, enchia em ~25 h: o site dizia
// "achados na semana" mas mostrava um dia. 500 cobre os 7 dias; o feed fica
// em ~220 KB e as imagens do site carregam sob demanda (lazy).
const RETENCAO_MS = 7 * 24 * 3600e3;
const MAX_ITENS   = 500;

// Debounce longo de proposito: cada push vira commit e rebuild do Pages. Dez
// minutos de atraso na vitrine nao muda nada para quem navega, e evita dezenas
// de commits por dia.
const DEBOUNCE_MS  = 10 * 60 * 1000;
// Varredura periodica: cupom expira sozinho, sem nenhuma oferta nova acontecer.
// Sem isso a aba Cupons mostraria codigo vencido ate o proximo envio.
const INTERVALO_MS = 30 * 60 * 1000;

const REPOS_APOSENTADOS = new Set(['davileles/tsp-site']);
function reposPublicos() {
  const lista = String(process.env.GITHUB_REPO_PUBLICO || 'davileles/tica-site')
    .split(',').map(s => s.trim()).filter(s => s && !REPOS_APOSENTADOS.has(s));
  return lista.length ? lista : ['davileles/tica-site'];
}
function linkGrupo()   { return process.env.TSP_LINK_GRUPO || 'https://ir.ticapromos.com.br/geral'; }
function ativo()       { return !!process.env.GITHUB_TOKEN; }

let _publicadas = [];
let _timer = null;
let _ultimoErro = null;
let _ultimaPublicacao = null;

// Resolvedor do link de resgate, injetado pelo server no boot. E a MESMA funcao
// que monta o "resgate o cupom aqui" da mensagem do WhatsApp — importar daqui
// criaria ciclo de modulos, entao ela chega por parametro.
let _resolverLink = null;

// ── ESTADO LOCAL ─────────────────────────────────────────────────────────────

export function carregarPublicadas() {
  try {
    if (existsSync(ARQ_LOCAL)) {
      const d = JSON.parse(readFileSync(ARQ_LOCAL, 'utf-8'));
      _publicadas = Array.isArray(d) ? d : [];
      console.log('[FEED] ' + _publicadas.length + ' publicacao(oes) carregada(s).');
    }
  } catch (e) {
    console.warn('[FEED] Erro ao carregar publicadas:', e.message);
    _publicadas = [];
  }
  return _publicadas;
}

function salvarPublicadas() {
  try {
    if (!existsSync(SESSAO_DIR)) mkdirSync(SESSAO_DIR, { recursive: true });
    writeFileSync(ARQ_LOCAL, JSON.stringify(_publicadas), 'utf-8');
  } catch (e) { console.warn('[FEED] Erro ao salvar publicadas:', e.message); }
}

function podar() {
  const corte = Date.now() - RETENCAO_MS;
  _publicadas = _publicadas
    .filter(o => new Date(o.enviadoEm).getTime() > corte)
    .slice(0, MAX_ITENS);
}

// A URL que vem do radar e dimensionada para o thumbnail do WhatsApp: a Amazon
// entrega _SL160_, que num card de 212px em tela retina fica visivelmente
// borrado. O mesmo caminho serve tamanhos maiores trocando o sufixo, e 400px
// custa ~7KB. Se a variante nao existir, o onerror do site tira a imagem.
function imagemParaVitrine(url) {
  if (!url) return null;
  return url.replace(/\._SL\d+_\./, '._SL400_.');
}

function num(v) {
  const n = Number(v);
  return isFinite(n) && n > 0 ? n : null;
}

/**
 * Registra uma oferta de marketplace que acabou de sair nos grupos.
 * Nao lanca: falha aqui nunca pode derrubar um envio que ja aconteceu.
 *
 * @param {object} oferta  item da fila, com dadosExtraidos preenchido
 * @param {number} grupos  em quantos grupos entrou (so para log)
 */
export function registrarPublicacao(oferta, grupos = 0) {
  try {
    const d = oferta?.dadosExtraidos;
    // Sem link nao ha o que publicar: o card da vitrine e o proprio link.
    if (!d?.link || !d?.titulo) return null;

    const item = {
      id:         String(oferta.id || ''),
      loja:       nomeLojaPublico(d.loja),
      titulo:     String(d.titulo).slice(0, 180),
      link:       d.link,
      imagem:     imagemParaVitrine(d.imagemUrl),
      preco:      num(d.precoFinal ?? d.preco),
      precoDe:    num(d.precoDe),
      desconto:   num(d.desconto),
      cupom:      d.cupom?.codigo || (typeof d.cupom === 'string' ? d.cupom : null),
      enviadoEm:  oferta.enviadoEm || new Date().toISOString(),
    };

    // Mesmo produto reofertado: o card antigo sai e o novo assume o topo, senao
    // a vitrine mostraria o mesmo item com dois precos diferentes.
    _publicadas = _publicadas.filter(o => o.link !== item.link);
    _publicadas.unshift(item);
    podar();
    salvarPublicadas();
    agendarPublicacao();
    console.log('[FEED] Registrado no feed publico: ' + item.titulo.slice(0, 50)
      + (grupos ? ' (' + grupos + ' grupo(s))' : ''));
    return item;
  } catch (e) {
    console.warn('[FEED] Falha ao registrar publicacao:', e.message);
    return null;
  }
}

// Loja a partir do dominio do link, para envio manual (o card do painel nao
// traz a loja num campo proprio quando a descricao vem vazia).
// Lojas fora das principais chegam como "Outro: Nome" (convencao interna da
// extracao). No site publico aparece so o nome. O link de afiliado continua
// resolvido com o valor original.
function nomeLojaPublico(loja) {
  return String(loja || '').replace(/^\s*outros?\s*:\s*/i, '').trim();
}

function lojaDoLink(url) {
  let h = '';
  try { h = new URL(url).hostname.toLowerCase(); } catch { return ''; }
  if (/(^|\.)amazon\.|(^|\.)amzn\./.test(h)) return 'Amazon';
  if (/mercadoli[vb]re|(^|\.)meli\.la$/.test(h)) return 'Mercado Livre';
  if (/shopee|(^|\.)shp\.ee$/.test(h)) return 'Shopee';
  if (/magazineluiza|magalu/.test(h)) return 'Magalu';
  return '';
}

/**
 * Registra no site uma oferta enviada a mao pelo painel (envio imediato, na
 * janela ou agendado) que saiu com card de produto. Sem card nao ha link nem
 * imagem para a vitrine: mensagem livre e aviso ficam de fora de proposito.
 * Nao lanca: falha aqui nunca pode derrubar um envio que ja aconteceu.
 *
 * @param {object} preview  { link, titulo, descricao: 'R$ 99,90 · Loja', imagemUrl }
 * @param {number} grupos   em quantos grupos entrou (so para log)
 */
export function registrarEnvioManual(preview, grupos = 0) {
  try {
    if (!preview?.link || !preview?.titulo) return null;
    const desc = String(preview.descricao || '');
    const mPreco = desc.match(/R\$\s*([\d.]+(?:,\d{1,2})?)/);
    const preco = mPreco ? Number(mPreco[1].replace(/\./g, '').replace(',', '.')) : null;
    const lojaDesc = desc.includes('·') ? desc.split('·').pop().trim() : '';
    return registrarPublicacao({
      id: 'm' + Date.now(),
      enviadoEm: new Date().toISOString(),
      dadosExtraidos: {
        link:      preview.link,
        titulo:    preview.titulo,
        imagemUrl: preview.imagemUrl || null,
        loja:      nomeLojaPublico(lojaDesc) || lojaDoLink(preview.link),
        preco,
      },
    }, grupos);
  } catch (e) {
    console.warn('[FEED] Falha ao registrar envio manual:', e.message);
    return null;
  }
}

// ── MONTAGEM DOS ARQUIVOS PUBLICOS ───────────────────────────────────────────

function montarFeed() {
  podar();
  return {
    atualizadoEm: new Date().toISOString(),
    grupoUrl: linkGrupo(),
    ofertas: _publicadas,
  };
}

// 'observacao' guarda tanto nota util ao cliente quanto rotulo de origem posto
// pelo coletor. Rotulo de origem nao diz nada a quem vai usar o cupom.
const OBS_INTERNAS = new Set(['awin', 'ml', 'mercado livre', 'meli', 'manual', 'telegram', 'shopee']);
function obsPublica(obs) {
  const t = String(obs || '').trim();
  return t && !OBS_INTERNAS.has(t.toLowerCase()) ? t : null;
}

function linkDaLoja(loja, codigo) {
  if (!_resolverLink) return null;
  try { return _resolverLink(loja, codigo) || null; } catch { return null; }
}

function montarCupons() {
  const itens = listarCuponsBase()
    // Vitrine publica de cupons e o caso mais generico que existe: o visitante
    // chega sem produto na mao. Cupom de selecao fechada aqui vira promessa
    // quebrada no checkout, entao fica de fora — ele so aparece atrelado ao
    // produto especifico em que vale.
    .filter(cupomGeralDisponivel)
    // Provisorio (so o codigo, aguardando a extensao ler a regra, 20/12/2026):
    // valor 0, nunca vai a publico.
    .filter(c => c.provisorio !== true)
    .map(c => ({
      codigo:     c.codigo,
      loja:       nomeLojaPublico(c.loja),
      tipo:       c.tipo,               // 'pct' | 'reais'
      valor:      c.valor,
      minimo:     c.minimo ?? null,     // piso do pedido
      maximo:     c.maximo ?? null,     // teto do produto elegivel
      limite:     c.limite ?? null,     // teto do desconto (so em percentual)
      observacao: obsPublica(c.observacao),
      validadeAte: c.validadeAte,
      // Link de afiliado da loja. Sem link o site mostra so o botao de copiar:
      // melhor isso do que mandar o visitante procurar a loja sozinho.
      url: linkDaLoja(c.loja, c.codigo),
    }))
    // Maior desconto primeiro dentro de cada loja, lojas em ordem alfabetica.
    .sort((a, b) => a.loja.localeCompare(b.loja, 'pt-BR') || b.valor - a.valor);

  return {
    atualizadoEm: new Date().toISOString(),
    grupoUrl: linkGrupo(),
    cupons: itens,
  };
}

// ── PUBLICACAO NO REPOSITORIO ────────────────────────────────────────────────

async function api(repo, caminho, opcoes = {}) {
  return fetch('https://api.github.com/repos/' + repo + '/contents/' + caminho, {
    ...opcoes,
    headers: {
      'Authorization': 'Bearer ' + process.env.GITHUB_TOKEN,
      'Accept': 'application/vnd.github+json',
      'Content-Type': 'application/json',
      ...(opcoes.headers || {}),
    },
    signal: AbortSignal.timeout(20000),
  });
}

// Compara ignorando 'atualizadoEm': sem isso todo ciclo geraria commit, porque
// o carimbo de hora sempre muda mesmo quando nada mudou de fato.
function mesmoConteudo(remotoTexto, novo) {
  try {
    const { atualizadoEm: _a, ...r } = JSON.parse(remotoTexto);
    const { atualizadoEm: _b, ...n } = novo;
    return JSON.stringify(r) === JSON.stringify(n);
  } catch { return false; }
}

async function enviarArquivoNoRepo(repo, caminho, objeto) {
  const conteudo = JSON.stringify(objeto, null, 2);

  // SHA sempre fresco imediatamente antes do PUT: o repositorio recebe commits
  // de outros processos e um SHA reaproveitado falha com 409.
  let sha = null;
  const atual = await api(repo, caminho);
  if (atual.ok) {
    const d = await atual.json();
    sha = d.sha;
    if (mesmoConteudo(Buffer.from(d.content, 'base64').toString('utf-8'), objeto)) return false;
  } else if (atual.status !== 404) {
    throw new Error('leitura de ' + repo + '/' + caminho + ': HTTP ' + atual.status);
  }

  const res = await api(repo, caminho, {
    method: 'PUT',
    body: JSON.stringify({
      message: 'chore(site): atualiza ' + caminho,
      content: Buffer.from(conteudo, 'utf-8').toString('base64'),
      ...(sha ? { sha } : {}),
    }),
  });
  if (!res.ok) throw new Error('PUT ' + repo + '/' + caminho + ': HTTP ' + res.status + ' ' + (await res.text()).slice(0, 160));
  return true;
}

// Publica o MESMO arquivo em todos os repositorios da lista. Falha em um nao
// impede os outros: com dois sites no ar, um repositorio fora do ar nao pode
// deixar o outro com o feed velho — e o erro precisa aparecer no log em vez de
// abortar o ciclo inteiro em silencio.
async function enviarArquivo(caminho, objeto) {
  let mudou = false;
  const erros = [];
  for (const repo of reposPublicos()) {
    try {
      if (await enviarArquivoNoRepo(repo, caminho, objeto)) mudou = true;
    } catch (e) {
      erros.push(repo + ': ' + e.message);
      console.error('[FEED] Falha em ' + repo + '/' + caminho + ': ' + e.message);
    }
  }
  if (erros.length === reposPublicos().length) throw new Error(erros.join(' | '));
  return mudou;
}

/** Publica os dois arquivos agora, sem esperar o debounce. */
export async function publicarAgora() {
  if (!ativo()) return { ok: false, erro: 'GITHUB_TOKEN ausente.' };
  try {
    const feed   = await enviarArquivo('dados/feed.json', montarFeed());
    const cupons = await enviarArquivo('dados/cupons.json', montarCupons());
    _ultimoErro = null;
    if (feed || cupons) {
      _ultimaPublicacao = new Date().toISOString();
      console.log('[FEED] Publicado — ' + (feed ? 'feed ' : '') + (cupons ? 'cupons' : '') + '.');
    }
    return { ok: true, feed, cupons };
  } catch (e) {
    _ultimoErro = e.message;
    console.error('[FEED] Falha ao publicar:', e.message);
    return { ok: false, erro: e.message };
  }
}

/** Agenda a publicacao. Chamadas repetidas na janela reiniciam o timer. */
export function agendarPublicacao() {
  if (!ativo()) return;
  if (_timer) clearTimeout(_timer);
  _timer = setTimeout(() => {
    _timer = null;
    publicarAgora().catch(e => console.error('[FEED] Erro inesperado:', e.message));
  }, DEBOUNCE_MS);
}

/** Liga a varredura periodica. Chamado uma vez no boot. */
export function iniciarFeedPublico(deps = {}) {
  _resolverLink = typeof deps.resolverLink === 'function' ? deps.resolverLink : null;
  carregarPublicadas();
  if (!ativo()) {
    console.log('[FEED] GITHUB_TOKEN ausente — vitrine publica desligada.');
    return;
  }
  setInterval(() => {
    publicarAgora().catch(() => {});
  }, INTERVALO_MS);
  // Primeira publicacao 1min apos o boot, ja com a base de cupons carregada.
  setTimeout(() => publicarAgora().catch(() => {}), 60e3);
  console.log('[FEED] Vitrine publica ativa — ' + reposPublicos().join(', ') + ' (dados/)');
}

export function estadoFeedPublico() {
  return {
    ativo: ativo(),
    repos: reposPublicos(),
    ofertas: _publicadas.length,
    cupons: montarCupons().cupons.length,
    ultimaPublicacao: _ultimaPublicacao,
    ultimoErro: _ultimoErro,
    grupoUrl: linkGrupo(),
    resolverLinkAtivo: !!_resolverLink,
  };
}
