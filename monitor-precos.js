// ═══════════════════════════════════════════════════════════════════════════
// monitor-precos.js — Monitor de queda de preco da vitrine (Shopee e ML).
//
// Problema que resolve: hoje a operacao depende de alguem (ou de outro grupo)
// achar a oferta. Aqui a vitrine deixa de ser so um catalogo de disparo manual
// e vira uma lista VIGIADA: o servidor le o preco de cada produto de tempos em
// tempos, guarda a serie e dispara sozinho quando o preco cai de verdade.
//
// Decisao central: o gatilho NAO usa o "% de desconto" que a loja anuncia. Esse
// numero e inflado — o "de R$ 299" costuma ser ficcao e postar em cima dele
// queima o grupo. O gatilho usa a serie que o proprio servidor construiu:
//   queda = 1 - preco_atual / mediana_dos_ultimos_30_dias
// e, opcionalmente, exige que o preco esteja no menor patamar dos ultimos 90
// dias. Enquanto a serie nao amadurece (maturidadeMinDias) o produto nao
// dispara: e a diferenca entre "esta barato" e "parece barato".
//
// Duas engrenagens separadas, de proposito:
//   1. VARREDURA  le precos e empilha candidatos numa fila com score.
//   2. PUBLICADOR consome a fila com cadencia, cota e janela de horario.
// Separar as duas e o que da ritmo constante: numa terca sem queda nenhuma a
// fila esvazia devagar, e numa Black Friday nao saem 6 ofertas em 10 minutos.
//
// Tudo configuravel em tela (/monitor-precos/config) — nada de decisao de
// operacao em constante de codigo ou variavel de ambiente.
//
// Dependencias injetadas por iniciarMonitorPrecos(): o modulo nao importa nada
// do server.js para nao criar ciclo com um arquivo de meio milhao de bytes.
// ═══════════════════════════════════════════════════════════════════════════

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { agendarPush, baixarArquivoDoGitHub } from './sync-github.js';
import { registrarSeloPreco, registrarSeloQueda, registrarSeloLinhas, listarVitrine, itemVitrine, salvarItemVitrine, removerItemVitrine, cupomPorCodigo, cupomVigente, calcularDesconto, marcarDisparo, itensDoGrupo, trilhas,
         buscarProdutos as buscarProdutosAmazon, normalizar as normalizarAmazon, lerCuponsPaginaAmazon } from './radar-amazon.js';
import { credencialTsp } from './config-tsp.js';
import { classificarProduto, categoriaConfiavel, avaliarCuradoriaNicho } from './categorizador.js';
import { buscarProdutoShopee, normalizarShopee, credenciaisShopeeOk } from './radar-shopee.js';
import { buscarDadosProdutoMl, precoCatalogoApiMl, tokenAffOk, catalogoSemOfertaMl, idCatalogoMl } from './radar-ml.js';

const SESSAO_DIR = './sessao';
const ARQ_CFG    = 'monitor_precos_config.json';
const ARQ_HIST   = 'precos_hist.json';
const ARQ_ESTADO = 'monitor_precos_estado.json';
// Escrito pelo coletor (GitHub Actions), somente LIDO aqui.
const ARQ_EPC    = 'epc-produtos.json';
// Vigilancia leve do que foi CAPTURADO nos grupos-fonte (20/11/2026). Lista
// separada da vitrine para nao encher o catalogo do painel.
const ARQ_CAPT   = 'precos_captura.json';
// Referencia longa do Keepa (21/11/2026): mediana de 12 meses + preco de
// tabela por ASIN. Arquivo proprio e pequeno (~60 bytes por produto): a serie
// diaria continua com 120 dias de retencao.
const ARQ_REF    = 'precos_keepa_ref.json';
const REF_LONGA_VALIDADE_DIAS = 120;
// Historico importado do Keepa (Amazon), um arquivo por mes, guardado como
// pontos de mudanca do minimo diario (nao um ponto por dia): cabe folgado no
// ~1 MB que a Contents API devolve.
function nomeShardKeepa(mes) { return 'precos_keepa_' + mes + '.json'; }
// Historico externo por fonte (21/11/2026): 'keepa' (Amazon) e 'descontinho'
// (Shopee, descontinho.app). Os dois vivem em h.diasK (o dia nosso vence) e
// cada fonte tem os proprios arquivos, para um nao inchar o outro.
const FONTES_EXTERNAS = { keepa: 'Amazon', descontinho: 'Shopee' };
function nomeShardExterno(mes, fonte = 'keepa') {
  return fonte === 'keepa' ? nomeShardKeepa(mes) : 'precos_' + fonte + '_' + mes + '.json';
}
const fonteDoHist = h => h?.fonteK || 'keepa';

const TZ_SP = 'America/Sao_Paulo';

// Retencao da serie. 90 dias e o horizonte do "menor preco recente" — mais que
// isso comeca a comparar com precos de outra realidade de mercado.
const DIAS_RETENCAO = 120;

// Lojas com leitura de preco por API oficial. Magalu e Awin ficam de fora: nao
// ha leitura confiavel de preco fora do momento do disparo, e monitorar preco
// que so se conhece na hora de enviar nao e monitorar coisa nenhuma.
//
// A Amazon le em LOTE de 10 ASINs por chamada (getItems da Creators API), o que
// a torna a loja mais barata de vigiar das tres — 250 produtos custam 25
// chamadas, contra 250 na Shopee e no ML, que so aceitam um item por vez.
// Amazon DE VOLTA a vigilancia (ago/2026): a conta de Associados ficou elegivel,
// o getItems voltou a responder 200 e a leitura saiu da conta separada — nao ha
// mais credencial emprestada cujo uso precisasse ficar restrito a montagem das
// ofertas. A serie do mes continua no shard e volta a ser alimentada de onde
// parou. Para tirar de novo, basta remover 'Amazon' da lista.
export const LOJAS_MONITORAVEIS_PRECO = ['Amazon', 'Shopee', 'Mercado Livre'];

// ASIN sintetico de outra rede que mora na mesma vitrine. Nao e produto Amazon
// e nao pode ir para o getItems.
const RE_ASIN_AMAZON = /^B[A-Z0-9]{9}$/;

function ehItemAmazon(item) {
  return item?.loja === 'Amazon' && RE_ASIN_AMAZON.test(String(item.asin || ''));
}

function credenciaisAmazonOk() {
  return !!(credencialTsp('AMZ_CLIENT_ID') && credencialTsp('AMZ_CLIENT_SECRET'));
}

// Itens da vitrine efetivamente sob monitoramento. Ponto unico de verdade:
// varredura, tabela do painel e simulacao precisam enxergar exatamente o mesmo
// conjunto, senao o painel promete vigiar produto que a varredura ignora.
// O filtro por ASIN valido barra o que mora na mesma vitrine mas nao e produto
// Amazon (itens AWIN- herdam a loja padrao no cadastro).
function itensMonitorados({ comCaptura = false } = {}) {
  const vit = listarVitrine().filter(i =>
    _cfg.varredura.lojas.includes(i.loja) && (i.loja !== 'Amazon' || ehItemAmazon(i)));
  if (!comCaptura || !_cfg.vigilancia?.captura?.ativo) return vit;
  // Vigilancia de captura: so a varredura enxerga. Painel e simulacao seguem
  // com a vitrine, para a tabela nao ganhar milhares de linhas.
  const ids = new Set(vit.map(i => i.asin));
  const extra = Object.values(_capt).filter(i => !ids.has(i.asin)
    && _cfg.varredura.lojas.includes(i.loja) && (i.loja !== 'Amazon' || ehItemAmazon(i)));
  return vit.concat(extra);
}

// ── NICHOS SEM GERAL (18/12/2026, nicho cafe) ────────────────────────────────
// Produto curado num destes nichos (item.nicho) so sai nos destinos das trilhas
// da PROPRIA categoria: nunca espelha no geral nem entra em trilha geral ou de
// outro nicho. Sem trilha do nicho com grupo de destino, o monitor nao publica
// (veredito "nicho X sem grupo, so monitora") — a serie segue sendo gravada.
// Env NICHOS_SEM_GERAL (CSV); ausente = 'cafe', string vazia desliga. Ver
// nicho-cafe.js.
const NICHOS_SEM_GERAL = (process.env.NICHOS_SEM_GERAL === undefined ? 'cafe' : process.env.NICHOS_SEM_GERAL)
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
let _semGrupoVereditos = 0;
const _semGrupoUltimos = [];   // ultimos 30 vereditos "sem grupo" (memoria, desde o boot)
export function nichosSemGeral() { return NICHOS_SEM_GERAL.slice(); }
export function nichoSemGeral(nicho) {
  const n = String(nicho || '').trim().toLowerCase();
  return !!n && NICHOS_SEM_GERAL.includes(n);
}
/** Ha trilha desta categoria com pelo menos um grupo de destino? */
export function nichoTemGrupo(nicho) {
  const n = String(nicho || '').trim();
  if (!n) return false;
  try { return trilhas().some(t => t.categoria === n && t.destinos.length > 0); }
  catch (e) { return false; }
}
// Nicho sem geral e sem grupo do nicho: nao publica por caminho nenhum.
function nichoSoMonitora(nicho) { return nichoSemGeral(nicho) && !nichoTemGrupo(String(nicho).trim()); }
function motivoSemGrupo(nicho) { return 'nicho ' + String(nicho || '').trim() + ' sem grupo, so monitora'; }
// Candidato da fila: o nicho curado do item na vitrine manda; sem item, o
// proprio candidato curado.
function candidatoSoMonitora(c) {
  const it = c?.asin ? itemPublicavel(c.asin) : null;
  return nichoSoMonitora(it?.nicho) || (!!c?.curado && !it && nichoSoMonitora(c?.nicho));
}
function registrarSemGrupo(c, onde) {
  const nicho = String(itemPublicavel(c?.asin)?.nicho || c?.nicho || '').trim();
  _semGrupoVereditos++;
  _semGrupoUltimos.unshift({ em: new Date().toISOString(), asin: c?.asin || null, nome: String(c?.nome || '').slice(0, 90),
    nicho, preco: c?.preco ?? null, quedaPct: c?.quedaPct ?? null, onde });
  _semGrupoUltimos.splice(30);
  console.log('[PRECOS] ' + (String(c?.nome || '').slice(0, 60) || c?.asin) + ' (' + (c?.asin || '?') + ') — '
    + motivoSemGrupo(nicho) + ' (' + onde + (Number.isFinite(c?.quedaPct) ? ', queda ' + c.quedaPct + '%' : '') + ').');
}

// ── CONFIG PADRAO ────────────────────────────────────────────────────────────
// Comeca DESLIGADA e em modo sombra: subir esta versao nao muda nada no grupo.
// O operador liga em tela depois de ver a fila enchendo com coisa que ele
// aprovaria.
const CFG_PADRAO = {
  ativo: false,
  calibragemRegras: '',   // ultima calibragem unica das regras aplicada no boot (CALIBRAGEM_REGRAS)
  calibragemCafe: '',     // calibragem unica do nicho cafe (nicho-cafe.js, CALIBRAGEM_CAFE)
  // Curadoria que aprende: cada recusa na fila pede motivo, e o motivo pode
  // virar regra (termo no nome, produto, loja) — o candidato seguinte que bater
  // na regra e reprovado com 'evitado: ...' antes de gastar leitura.
  curadoria: {
    termosEvitados: [],     // [{ termo, motivo, em }] casado no nome do produto (sem acento, sem caixa)
    produtosEvitados: [],   // [{ asin, motivo, em }]
    lojasEvitadas: [],      // [{ loja, motivo, em }]
    recusas: [],            // ultimas 300 recusas: { asin, nome, loja, motivo, aprendeu, em }
  },
  // 'off'    nao avalia nada
  // 'sombra' avalia, pontua e enfileira — mas nunca envia (a fila vira relatorio)
  // 'on'     envia respeitando janela, cota e intervalo
  modo: 'sombra',

  varredura: {
    intervaloMin: 60,      // de quanto em quanto tempo relê a vitrine inteira
    lote: 20,              // produtos por rodada antes da pausa
    pausaMs: 1500,         // respiro entre lotes (rate limit das APIs)
    lojas: ['Amazon', 'Shopee', 'Mercado Livre'],

    // ── CAMADAS ──
    // Sem camada, a lista cresce ate a varredura completa demorar mais que o
    // proprio intervalo e comecar a atropelar a si mesma. Como registrarPreco
    // guarda o MENOR preco do dia, um ponto a cada N dias mantem a mediana
    // honesta para a cauda — o que precisa de leitura diaria e so o que foi
    // divulgado ha pouco e ainda pode voltar a ser.
    quenteDias: 14,        // divulgado nos ultimos N dias = camada quente
    friaCadaDias: 3,       // a cauda e relida 1x a cada N dias
    // Teto duro da lista inteira. Estourou, corta pelo fim da fila fria.
    maximoVigiados: 1500,
  },

  // ── VIGILANCIA AUTOMATICA ──
  // Todo produto DIVULGADO entra na varredura para ganhar linha de preco. O
  // criterio e divulgacao, nao captura: capturar e ~100 produtos/dia e a lista
  // estouraria em semanas, enquanto divulgado sao ~20 distintos/dia — e e
  // exatamente o conjunto que interessa, porque a pergunta que a serie responde
  // ("este preco e bom?") so e feita sobre produto que a gente divulga.
  vigilancia: {
    ativo: true,
    // Dias sem divulgacao apos os quais o produto sai da varredura. Item
    // cadastrado a mao ou semeado por EPC nunca e expurgado por aqui.
    expurgoDias: 60,
    // CAPTURA (20/11/2026): todo produto capturado num grupo-fonte entra numa
    // vigilancia leve, fora da vitrine. Sem isto a serie de quem nunca foi
    // divulgado so recebia ponto quando alguem postava o produto — sempre no
    // preco de promocao — e a "mediana" virava o preco promocional. Leitura 1x
    // por dia nos primeiros 'diariaDias', depois 1x a cada friaCadaDias.
    captura: {
      ativo: true,
      lojas: ['Amazon', 'Mercado Livre'],
      expurgoDias: 30,      // sem nova captura ha N dias -> sai
      diariaDias: 14,
      maximo: 2500,
      porRodada: 300,       // teto de leituras de captura por varredura
      geraCandidato: false, // so alimenta a serie; nao vira candidato do monitor
    },
  },
  // TRES LINHAS DE PRECO (20/11/2026, veredito em sombra):
  //   cheio   mediana das LEITURAS (varredura, Keepa) dos ultimos 90 dias
  //   promo   mediana dos precos nos dias em que o produto foi CAPTURADO
  //   minimo  menor preco dos ultimos 90 dias (hoje fora)
  linhas: {
    minCheio: 5,                 // leituras para a linha cheia valer
    minPromo: 2,                 // dias de captura para o patamar valer
    minDiasMinimo: 5,            // dias de serie para o "minimo" valer
    tolMinimoPct: 2,
    imperdivelAbaixoPromoPct: 3,
    promoFolgaPct: 2,
    falsoAteCheioPct: 2,
    quedaBoaSemPromoPct: 12,
    // Imperdivel exige estar pelo menos N% abaixo do preco cheio (21/11/2026:
    // na analise de 20/11, Johnnie Walker 18, purificador e fone estavam no
    // menor preco de 90 dias mas so 3-7% abaixo do normal).
    minDescontoImperdivelPct: 8,
    // Preco normal RECENTE (24/11/2026, analise dos envios de 23/11): a mediana
    // de 12 meses do Keepa e a tabela da Amazon ficaram acima do preco que o
    // produto pratica ha semanas (martelete Bosch parado em R$ 650 desde 03/11
    // saiu "imperdivel 14% abaixo" contra a mediana de 12 meses de R$ 759,90).
    // O preco cheio passa a considerar tambem a mediana das LEITURAS (dias sem
    // captura) dos ultimos 30 dias, com pelo menos 'minCheio30' leituras.
    // cheioRecente:0 desliga sem deploy.
    cheioRecente: 1,
    minCheio30: 5,
    // Boa oferta exige pelo menos N% abaixo do preco cheio (JW Black 1L saiu
    // com 3% de queda como selo).
    minDescontoBoaPct: 5,
    // Amazon: imperdivel/boa so derruba o veto da serie de 30 dias se o preco
    // pago estiver pelo menos N% abaixo da mediana de 30 dias (23/11: 17 das
    // 51 liberadas sairam exatamente na mediana). 0 desliga a exigencia.
    aprovaAmazonMinQueda30Pct: 5,
    // Referencia longa (21/11/2026, analise de 1.125 ofertas de 07-21/11): a
    // mediana de 90 dias so enxerga ~4 meses e, perto da Black Friday, pega
    // tanto promocao de julho quanto preco inflado de setembro. O preco cheio
    // passa a ser o MENOR entre (a) a mediana de 90 dias, (b) a mediana de 12
    // meses do Keepa e (c) o preco de tabela da Amazon (LISTPRICE) — preco
    // "normal" acima da tabela da propria loja nao e normal (ex.: camiseta
    // Henley a R$ 755 com tabela de R$ 259; mamadeira a R$ 53 com tabela de
    // R$ 31,90). 0 desliga cada um sem deploy.
    referenciaLonga: 1,
    minDiasLongo: 90,            // dias de serie nos 12 meses para a mediana longa valer
    tetoTabela: 1,
    // Selo na mensagem (pedido do Davi, 21/11/2026): imperdivel e boa ganham
    // marca na linha do {{menor_preco}}. seloAtivo=0 desliga.
    seloAtivo: 1,
    seloMinDescontoPct: 5,      // abaixo disso a % nao aparece no selo
  },

  publicacao: {
    janelas: [{ inicio: '08:00', fim: '21:00' }],
    intervaloMin: 45,      // espacamento minimo entre duas ofertas do monitor
    // Cota DIARIA por loja. O pedido inicial e 10 por loja; sobe em tela sem
    // deploy quando o volume convencional der espaco.
    cotaPorLoja: { 'Amazon': 10, 'Shopee': 10, 'Mercado Livre': 10 },
    cotaRadar: 5,            // radar do Keepa: cota propria, fora da cota da loja (21/11/2026)
    cupomSemPatamarPct: 20,  // queda com cupom a partir daqui dispensa o menor patamar de 90 dias
    // Cota DIARIA por nicho (soma das lojas). Sem isto o dia inteiro vira o
    // nicho que tiver mais produto cadastrado.
    cotaPorNicho: { geral: 18, bebidas: 6, infantil: 6, ferramentas: 6 },
    // Nicho e a categoria do classificador; 'geral' = sem categoria confiavel.
    aplicarCupom: true,    // usa o cupom VINCULADO ao produto (nunca escolhe um da base)
    // Avalia a queda tambem sobre o preco COM cupom, contra o historico de
    // preco com cupom. Desligado, o monitor volta a olhar so a etiqueta.
    considerarCupom: true,

    // ── PRODUTO CURADO (nicho declarado no cadastro) ──
    // Grupo nichado tem contrato diferente do grupo geral: quem entra num grupo
    // que so posta ferramenta ESPERA receber toda queda de ferramenta. Segurar
    // oferta por cota ali nao protege ninguem, so esvazia a promessa do grupo.
    // Por isso o item curado escapa da cota e do espacamento do geral — mas so
    // no destino nichado.
    curado: {
      // Espacamento minimo entre duas ofertas DENTRO do grupo nichado. Existe
      // para nao empilhar quatro mensagens no mesmo minuto quando a varredura
      // encontra varias quedas de uma vez, nao para racionar volume.
      intervaloMin: 5,
      // Desconto a partir do qual a oferta curada TAMBEM sai no grupo geral.
      // Abaixo disto ela fica so no nicho: ferramenta com 15% off interessa a
      // quem entrou no grupo de ferramentas, nao ao grupo geral, que ja tem o
      // radar inteiro alimentando ele.
      espelharGeralPct: 25,
      // O espelho no geral respeita a cota do geral? Ligado por padrao: e a
      // cota que impede o monitor de tomar conta do grupo geral.
      espelhoRespeitaCota: true,
    },
  },

  // ── DESEMPENHO REAL (ganho por clique) ──
  // O ledger epc-produtos.json diz quanto cada ASIN pagou por clique gasto nos
  // ultimos 90 dias. Duas funcoes aqui:
  //   semear  cadastra na vitrine, sozinho, o que ja provou que converte
  //   score   sobe na fila quem paga bem e VETA quem so consome clique
  // Sem o arquivo (coletor nunca rodou) tudo isto fica inerte e o monitor se
  // comporta exatamente como antes.
  desempenho: {
    semear: {
      ativo: false,          // liga o cadastro automatico na vitrine
      epcMin: 0.80,          // R$ por clique para o produto merecer ser vigiado
      cliquesMin: 10,        // amostra minima — EPC de 3 cliques nao e sinal
      maximo: 150,           // teto de produtos semeados no total
      porRodada: 25,         // teto por rodada, para nao inundar a vitrine de uma vez
    },
    // ── PRODUTOS ISCA ──
    // Os links que vao nas mensagens de CUPOM. O cupom nao tem produto: para
    // existir link rastreado, aponta-se para um produto qualquer, e o que
    // importa e o clique e a compra que a pessoa fizer nas 24h seguintes —
    // quase sempre de OUTRA coisa.
    //
    // Consequencia: no relatorio de produtos vinculados a isca acumula todo o
    // clique e quase nenhuma comissao, porque a comissao vai para o produto
    // efetivamente comprado. O EPC dela tende a zero POR DESENHO.
    //
    // Sem esta lista, o veto por desempenho barraria justamente o motor de
    // trafego: 60 cliques com EPC baixo e exatamente o retrato de uma isca
    // funcionando bem.
    iscas: [],
    score: {
      // Bonus no score = epc * pesoEpc. Com peso 8, um produto de R$ 0,90/clique
      // ganha ~7 pontos, na mesma ordem de grandeza do bonus de recorde (10).
      pesoEpc: 8,
      // Veto: produto com amostra suficiente e EPC pifio nao dispara, por mais
      // fundo que esteja o desconto. E o caso do iPad e da calca jeans: muito
      // clique, quase nenhum ganho.
      epcVeto: 0.30,
      cliquesParaVeto: 60,
    },
  },

  // ── AVISO DE CANDIDATOS ──
  // Todo produto que passa no gatilho e avisado no bot do Telegram (@ticopromosbot,
  // admins) — inclusive em modo sombra, que e justamente quando ninguem ve a
  // fila. Uma mensagem consolidada por varredura, e o mesmo produto so e avisado
  // de novo depois de cooldownHoras. O grupo do operador NAO recebe (out/2026:
  // la so vai alerta grave). Para desligar: avisos.candidatos = false.
  // Selo "Menor preço dos últimos X dias" no template ({{menor_preco}}). Vale
  // para QUALQUER disparo de produto que tenha serie, nao so os do monitor.
  selo: {
    ativo: true,
    minDias: 30,       // abaixo disso o selo nao impressiona e nao aparece
    minLeituras: 10,   // dias com leitura dentro da janela — serie rala nao sustenta a frase
    // Fallback quando o selo de dias nao cabe (serie curta, ou ja houve preco
    // menor): "42% abaixo do preço das últimas semanas", contra a MEDIANA do
    // preco real nos ultimos 30 dias (sem hoje). So com queda e leituras minimas.
    queda: true,
    quedaMinPct: 15,
    quedaMinLeituras: 7,
  },

  avisos: {
    candidatos: true,
    cooldownHoras: 24,
    // Quantos produtos do aviso ganham PREVIA: a mensagem montada exatamente
    // como sairia no grupo (template, cupom, preco lido agora). 0 desliga.
    previas: 5,
    // Cada previa vira CARD DE REVISAO no bot (out/2026): o item entra na fila de
    // aprovacao (/mkt/fila) com os botoes de sempre — Enviar agora, ajustes,
    // trilhas, descartar. Nada sai sozinho: em modo sombra so sai o que o
    // operador tocar. false volta a previa so de leitura.
    cards: true,
    // Card parado alem disto expira: o preco que justificou a oferta pode ter
    // voltado. Antes de enviar, o preco tambem e relido na loja.
    cardTtlHoras: 6,
  },

  // Regra padrao + sobrescrita por nicho. Nicho sem entrada em porNicho herda
  // integralmente o padrao.
  regras: {
    padrao: {
      quedaMinPct: 10,        // queda minima contra a mediana de 30 dias (12 -> 10 em 06/12/2026, aprovado pelo Davi)
      quedaMinReais: 15,      // e tambem em valor absoluto (30% de R$ 40 nao move ninguem)
      // Piso em reais proporcional (06/12/2026, aprovado pelo Davi): o piso
      // efetivo e o MENOR entre quedaMinReais e este % do preco de referencia —
      // produto barato precisa de 12% de queda em vez de R$ 15 fixos. 0 = piso
      // fixo como antes.
      quedaMinReaisPct: 12,
      exigirMinimo90d: true,  // so dispara no menor patamar recente
      toleranciaMinimoPct: 2, // "empatar" com o minimo conta como minimo
      maturidadeMinDias: 5,   // dias distintos de serie antes de poder disparar
      precoMin: 25,
      precoMax: 3000,
      reenvioMinDias: 10,     // cooldown por produto
      reenvioMesmoPrecoDias: 15, // ja enviado (qualquer via) a preco <= atual nesta janela -> segura
      exigirDisponivel: true,
    },
    porNicho: {},
  },

  // FILTRO DE DISPARO (set/2026): a serie julga o que sai dos DISPAROS
  // AUTOMATICOS (auto-envio do radar e listas). So opina sobre produto com serie
  // madura — produto novo, sem historico, segue o criterio de sempre.
  //   modo  'off'    nao julga
  //         'sombra' julga e registra (vereditos), nunca segura nada
  //         'ativo'  segura o que a regra vetar: radar vai para a fila manual,
  //                  lista pula o item
  //   vetar 'falsoDesconto' so o preco igual ou acima da mediana de 30 dias
  //         'semQuedaReal'  tambem queda abaixo do minimo do nicho / fora do
  //                          menor patamar de 90 dias
  // Disparo manual (painel, vitrine, bot) nunca e segurado: e decisao do operador.
  // listas: false (18/11/2026, decisao do Davi) — itens de LISTA nunca sao
  // pulados pelo filtro: listas sao produtos repetidos de proposito (campanha,
  // bonus de comissao). O filtro so peneira o que chega dos grupos-fonte.
  filtroDisparo: {
    modo: 'sombra',
    vetar: 'semQuedaReal',
    listas: false,
    // Rigor por nicho (18/11/2026, decisao do Davi): Bebidas no moderado (so
    // barra falso desconto); o resto segue no 'vetar' geral. Oferta que so
    // passa pelo moderado do nicho sai SO nos grupos do nicho (soNicho).
    vetarPorNicho: { bebidas: 'falsoDesconto' },
    // Queda minima (%) para a oferta que so passa pelo rigor do nicho. Em
    // 19/11/2026 o moderado de Bebidas soltou quedas de 0,1%, 0,9% e 1,5%,
    // preco de sempre. Abaixo do piso o nicho veta como o geral.
    pisoPorNicho: { bebidas: 3 },
  },

  // TRAVA DE QUEDA ANORMAL (08/10/2026): queda de 'pct'% ou mais contra a
  // mediana de 30 dias nao sai sozinha em NENHUMA loja — vira card de revisao
  // no bot. Queda desse tamanho e, quase sempre, preco lido errado (oferta
  // falsa no catalogo, variacao trocada, erro da loja) e nao promocao: a escada
  // de R$ 245 anunciada a R$ 99,50 teria parado aqui. Vale mesmo com o filtro
  // de disparo em 'sombra' ou 'off' — sao decisoes separadas. So julga produto
  // com 'minDias' de serie; o custo assumido e que uma queda real desse
  // tamanho espera o toque do operador.
  travaQueda: {
    ativo: true,
    pct: 50,
    minDias: 5,
  },
};

// ── ESTADO EM MEMORIA ────────────────────────────────────────────────────────
let _cfg    = clonar(CFG_PADRAO);
let _hist   = {};    // asin -> { n, loja, dias: { 'YYYY-MM-DD': min }, ult: {preco, precoDe, em, disponivel} }
let _epc    = { produtos: {} };   // ledger somente-leitura escrito pelo coletor
let _capt   = {};    // asin -> { asin, loja, nome, url, criadoEm, capturadoEm, capturas } (vigilancia de captura)
let _keepaAte = {};  // mes -> ultimo dia coberto pelo import do Keepa
let _refK = {};      // asin -> { m365, n365, lista, em } (referencia longa do Keepa, 21/11/2026)
let _ganchoCaptura = null;   // (asin, loja) -> void: chamado quando um produto entra na vigilancia de captura
let _estado = {      // fila de candidatos + contadores do dia
  fila: [],          // [{ asin, nome, loja, nicho, preco, mediana30, min90, quedaPct, quedaRs, score, recorde, em }]
  cotas: { dia: null, porLoja: {}, porNicho: {} },
  ultimoEnvioEm: 0,        // relogio do GERAL (espacamento longo, com cota)
  ultimoEnvioCuradoEm: 0,  // relogio do NICHO curado (espacamento curto, sem cota)
  ultimaVarredura: null,
  historicoDisparos: [],   // ultimos 200 disparos do monitor (auditoria em tela)
  avisados: {},            // asin -> ts do ultimo aviso de candidato (cooldown)
};

let _deps = null;          // injetadas no boot
let _varrendo = false;
let _publicando = false;
let _timerVarredura = null;

function clonar(o) { return JSON.parse(JSON.stringify(o)); }

// ── DATA / FUSO ──────────────────────────────────────────────────────────────
// Formatadores criados UMA vez (21/11/2026): new Intl.DateTimeFormat a cada
// chamada aloca memoria nativa do ICU que o GC quase nao ve. Com o historico
// do Keepa (milhoes de chamadas no boot) o processo passava de 24 GB e morria.
const _FMT_DIA_SP = new Intl.DateTimeFormat('en-CA', { timeZone: TZ_SP });
const _FMT_HM_SP  = new Intl.DateTimeFormat('en-GB', { timeZone: TZ_SP, hour: '2-digit', minute: '2-digit', hour12: false });
function diaSP(ts = Date.now()) {
  return _FMT_DIA_SP.format(new Date(ts));
}
function minutosSP(ts = Date.now()) {
  const p = _FMT_HM_SP
    .format(new Date(ts)).split(':');
  return (+p[0]) * 60 + (+p[1]);
}
function hhmmParaMin(s) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(s || '').trim());
  return m ? (+m[1]) * 60 + (+m[2]) : null;
}

// ── PERSISTENCIA ─────────────────────────────────────────────────────────────
function caminho(nome) { return SESSAO_DIR + '/' + nome; }

function ler(nome, padrao) {
  try {
    if (existsSync(caminho(nome))) return JSON.parse(readFileSync(caminho(nome), 'utf-8'));
  } catch (e) {
    console.log('[PRECOS] Falha ao ler ' + nome + ':', e.message);
  }
  return clonar(padrao);
}

function gravar(nome, dados, push = true) {
  try {
    if (!existsSync(SESSAO_DIR)) mkdirSync(SESSAO_DIR, { recursive: true });
    const compacto = nome === ARQ_HIST || nome === ARQ_CAPT || nome === ARQ_REF || /^precos_(hist|keepa|descontinho)_\d{4}-\d{2}\.json$/.test(nome);
    writeFileSync(caminho(nome), JSON.stringify(dados, null, compacto ? 0 : 2));
    if (push) agendarPush(nome);
  } catch (e) {
    console.error('[PRECOS] Falha ao gravar ' + nome + ':', e.message);
  }
}

// ── SHARD MENSAL DA SERIE DE PRECOS ─────────────────────────────────────────
// Em MEMORIA a serie continua sendo um objeto so, com chave de dia completa
// ('2026-08-20'). O que muda e a persistencia: em disco a serie vira um arquivo
// por mes, e dentro dele a chave e so o DIA ('20') — o mes ja esta no nome do
// arquivo, repeti-lo em cada ponto custava ~10 bytes por leitura por produto.
//
// Duas razoes para shardar por TEMPO e nao por loja ou nicho:
//   1. o que faz o arquivo crescer e o horizonte de 120 dias, nao a categoria;
//      dividir por loja daria 3 arquivos que crescem para sempre do mesmo jeito
//   2. shard de mes fechado e IMUTAVEL — a varredura so escreve o mes corrente,
//      entao as 24 gravacoes diarias param de reenviar a serie inteira
const ARQ_HIST_LEGADO = ARQ_HIST;
const RE_SHARD = /^precos_hist_(\d{4}-\d{2})\.json$/;

function nomeShard(mes) { return 'precos_hist_' + mes + '.json'; }
function mesDoDia(dia)  { return String(dia).slice(0, 7); }
function mesSP(ts = Date.now()) { return mesDoDia(diaSP(ts)); }

/** Meses que a janela de retencao alcanca, do mais novo para o mais antigo. */
function mesesNaJanela(qtd = null) {
  const n = qtd ?? Math.ceil(DIAS_RETENCAO / 30) + 1;
  const out = [];
  const hoje = new Date();
  for (let i = 0; i < n; i++) {
    out.push(mesSP(Date.UTC(hoje.getUTCFullYear(), hoje.getUTCMonth() - i, 15)));
  }
  return out;
}

/** Recorta de _hist so os pontos de um mes, com a chave curta do dia. */
function serializarShard(mes) {
  const out = {};
  for (const [asin, h] of Object.entries(_hist)) {
    const dias = {}, diasEf = {}, diasDe = {}, diasC = {}, diasL = {};
    for (const [d, v] of Object.entries(h.dias || {}))   if (mesDoDia(d) === mes) dias[d.slice(8)] = v;
    for (const [d, v] of Object.entries(h.diasEf || {})) if (mesDoDia(d) === mes) diasEf[d.slice(8)] = v;
    for (const [d, v] of Object.entries(h.diasDe || {})) if (mesDoDia(d) === mes) diasDe[d.slice(8)] = v;
    for (const [d, v] of Object.entries(h.diasC || {}))  if (mesDoDia(d) === mes) diasC[d.slice(8)] = v;
    for (const [d, v] of Object.entries(h.diasL || {}))  if (mesDoDia(d) === mes) diasL[d.slice(8)] = v;
    // Produto marcado sem oferta entra no shard corrente mesmo sem ponto no mes:
    // sem isto a marca morreria a cada deploy e o preco velho voltaria a valer.
    const semOferta = mes === mesSP() && ((h.ult?.disponivel === false && !!h.ult?.semOfertaEm) || !!h.ult?.falhaEm);
    if (!Object.keys(dias).length && !Object.keys(diasEf).length && !semOferta) continue;
    const reg = { n: h.n, loja: h.loja, dias, diasEf, diasDe };
    // Origem do ponto (20/11/2026): so os dias com captura carregam os dois
    // mapas, para o shard nao dobrar de tamanho.
    if (Object.keys(diasC).length) reg.diasC = diasC;
    if (Object.keys(diasL).length) reg.diasL = diasL;
    // A ultima leitura e estado corrente, nao historico: mora so no shard do
    // mes atual, senao um shard antigo restaurado sobrescreveria o preco de hoje.
    if (mes === mesSP() && h.ult) reg.ult = h.ult;
    out[asin] = reg;
  }
  return out;
}

/** Funde um shard lido do disco dentro de _hist, expandindo a chave do dia. */
function fundirShard(mes, dados) {
  for (const [asin, r] of Object.entries(dados || {})) {
    const h = _hist[asin] || { n: '', loja: '', dias: {}, diasEf: {}, ult: null };
    h.n = h.n || r.n || '';
    h.loja = h.loja || r.loja || '';
    if (!h.dias) h.dias = {};
    if (!h.diasEf) h.diasEf = {};
    if (!h.diasDe) h.diasDe = {};
    for (const [d, v] of Object.entries(r.dias   || {})) h.dias[mes + '-' + d]   = v;
    for (const [d, v] of Object.entries(r.diasEf || {})) h.diasEf[mes + '-' + d] = v;
    for (const [d, v] of Object.entries(r.diasDe || {})) h.diasDe[mes + '-' + d] = v;
    if (r.diasC) { if (!h.diasC) h.diasC = {}; for (const [d, v] of Object.entries(r.diasC)) h.diasC[mes + '-' + d] = v; }
    if (r.diasL) { if (!h.diasL) h.diasL = {}; for (const [d, v] of Object.entries(r.diasL)) h.diasL[mes + '-' + d] = v; }
    // Vence a leitura mais recente: shards sao fundidos do mais antigo para o
    // mais novo, mas o volume pode ter um shard velho de um deploy anterior.
    // O carimbo considera tambem a marca de sem oferta (que nao mexe em 'em').
    if (r.ult && (!h.ult || carimboUlt(r.ult) > carimboUlt(h.ult))) h.ult = r.ult;
    _hist[asin] = h;
  }
}

/** Grava o shard do mes corrente. Meses fechados nao sao reescritos. */
function gravarShardCorrente() {
  const mes = mesSP();
  gravar(nomeShard(mes), serializarShard(mes));
}

/**
 * Migracao do arquivo unico. Roda uma vez: se precos_hist.json ainda existir,
 * ele e lido, quebrado em shards e os shards sao gravados. O arquivo antigo NAO
 * e apagado do repo — se este deploy for revertido, a versao anterior precisa
 * encontrar a serie onde sempre esteve.
 */
function migrarHistoricoUnico() {
  const legado = ler(ARQ_HIST_LEGADO, null);
  if (!legado || !Object.keys(legado).length) return 0;
  for (const [asin, h] of Object.entries(legado)) {
    const atual = _hist[asin] || { n: '', loja: '', dias: {}, diasEf: {}, ult: null };
    atual.n = atual.n || h.n || '';
    atual.loja = atual.loja || h.loja || '';
    atual.dias = { ...(h.dias || {}), ...(atual.dias || {}) };
    atual.diasEf = { ...(h.diasEf || {}), ...(atual.diasEf || {}) };
    if (h.ult && !atual.ult) atual.ult = h.ult;
    _hist[asin] = atual;
  }
  const meses = new Set();
  for (const h of Object.values(_hist)) {
    for (const d of Object.keys(h.dias || {}))   meses.add(mesDoDia(d));
    for (const d of Object.keys(h.diasEf || {})) meses.add(mesDoDia(d));
  }
  for (const m of meses) gravar(nomeShard(m), serializarShard(m));
  console.log('[PRECOS] Migracao — serie unica quebrada em ' + meses.size + ' shard(s) mensal(is): '
    + [...meses].sort().join(', ') + '.');
  return meses.size;
}

/** Remove de _hist o que caiu fora do horizonte de retencao. */
function podarHistorico() {
  const corte = diaSP(Date.now() - DIAS_RETENCAO * 86400000);
  for (const h of Object.values(_hist)) {
    for (const d of Object.keys(h.dias || {}))   if (d < corte) delete h.dias[d];
    for (const d of Object.keys(h.diasEf || {})) if (d < corte) delete h.diasEf[d];
    for (const d of Object.keys(h.diasDe || {})) if (d < corte) delete h.diasDe[d];
    for (const d of Object.keys(h.diasC || {}))  if (d < corte) delete h.diasC[d];
    for (const d of Object.keys(h.diasL || {}))  if (d < corte) delete h.diasL[d];
    for (const d of Object.keys(h.diasK || {}))  if (d < corte) delete h.diasK[d];
  }
}

// ── HISTORICO DO KEEPA (Amazon) ─────────────────────────────────────────────
// h.diasK guarda o minimo diario importado do Keepa. Nao se mistura com h.dias
// (a nossa leitura): na estatistica, o dia que temos vence; o do Keepa so
// preenche o buraco. Em disco: pontos de mudanca por mes.
function serializarShardKeepa(mes, fonte = 'keepa') {
  const out = {};
  for (const [asin, h] of Object.entries(_hist)) {
    if (!h.diasK || fonteDoHist(h) !== fonte) continue;
    const dias = Object.keys(h.diasK).filter(d => mesDoDia(d) === mes).sort();
    if (!dias.length) continue;
    const ev = [];
    let ant = null, diaAnt = null;
    for (const d of dias) {
      const v = Math.round(h.diasK[d] * 100);
      const consecutivo = diaAnt && diffDias(diaAnt, d) === 1;
      if (v !== ant || !consecutivo) ev.push([d.slice(8), v]);
      ant = v; diaAnt = d;
    }
    out[asin] = { e: ev, f: dias[dias.length - 1].slice(8) };
  }
  return { _ate: fonte === 'keepa' ? (_keepaAte[mes] || null) : null, p: out };
}

function fundirShardKeepa(mes, dados, fonte = 'keepa') {
  if (!dados?.p) return;
  if (dados._ate && fonte === 'keepa') _keepaAte[mes] = dados._ate;
  for (const [asin, r] of Object.entries(dados.p)) {
    const ev = Array.isArray(r.e) ? r.e : [];
    if (!ev.length) continue;
    const h = _hist[asin] || { n: '', loja: FONTES_EXTERNAS[fonte] || 'Amazon', dias: {}, diasEf: {}, diasDe: {}, ult: null };
    if (!h.diasK) h.diasK = {};
    if (fonte !== 'keepa') h.fonteK = fonte;
    const fim = mes + '-' + (r.f || ev[ev.length - 1][0]);
    for (let i = 0; i < ev.length; i++) {
      const ini = mes + '-' + ev[i][0];
      const prox = i + 1 < ev.length ? mes + '-' + ev[i + 1][0] : null;
      const v = Number(ev[i][1]) / 100;
      let d = ini;
      for (let g = 0; g < 32 && d <= fim && (!prox || d < prox); g++) {
        if (v > 0) h.diasK[d] = v;
        d = diaSP(Date.parse(d + 'T12:00:00Z') + 86400000);
      }
    }
    _hist[asin] = h;
  }
}

/**
 * Grava no produto o minimo diario vindo do Keepa: { 'AAAA-MM-DD': preco }.
 * So dias dentro da retencao e ANTES de hoje (hoje e da nossa leitura).
 */
export function importarSerieKeepa(asin, diasMin, { nome = '', ate = null } = {}) {
  if (!asin || !diasMin) return 0;
  const corte = diaSP(Date.now() - DIAS_RETENCAO * 86400000);
  const hoje = diaSP();
  const h = _hist[asin] || { n: nome || '', loja: 'Amazon', dias: {}, diasEf: {}, diasDe: {}, ult: null };
  h.n = h.n || nome || '';
  h.loja = h.loja || 'Amazon';
  h.diasK = {};
  let n = 0;
  for (const [d, v] of Object.entries(diasMin)) {
    if (d < corte || d >= hoje || !Number.isFinite(v) || v <= 0) continue;
    h.diasK[d] = Math.round(v * 100) / 100;
    n++;
  }
  h.keepaEm = new Date().toISOString();
  _hist[asin] = h;
  const mesAte = mesDoDia(ate || diaSP(Date.now() - 86400000));
  for (const m of mesesNaJanela()) if (m <= mesAte) _keepaAte[m] = ate || diaSP(Date.now() - 86400000);
  return n;
}

/** Grava os arquivos do Keepa de toda a janela (chamado ao fim de cada lote). */
export function gravarShardsKeepa() { gravarShardsExternos('keepa'); }

/** Grava os arquivos de historico externo de uma fonte ('keepa' | 'descontinho'). */
export function gravarShardsExternos(fonte = 'keepa') {
  for (const m of mesesNaJanela()) {
    const s = serializarShardKeepa(m, fonte);
    if (Object.keys(s.p).length) gravar(nomeShardExterno(m, fonte), s);
  }
}

/**
 * Historico externo de outra fonte (hoje: Descontinho, Shopee). Diferente do
 * Keepa, a fonte so cobre ~30 dias: os dias novos SOMAM aos que ja estavam
 * (o dia que a fonte trouxe agora vence o antigo). So dias antes de hoje.
 */
export function importarSerieExterna(id, diasMin, { nome = '', loja = 'Shopee', fonte = 'descontinho' } = {}) {
  if (!id || !diasMin) return 0;
  const corte = diaSP(Date.now() - DIAS_RETENCAO * 86400000);
  const hoje = diaSP();
  const h = _hist[id] || { n: nome || '', loja, dias: {}, diasEf: {}, diasDe: {}, ult: null };
  // Produto que ja tem historico de outra fonte (Keepa) nao troca de fonte.
  if (h.diasK && Object.keys(h.diasK).length && fonteDoHist(h) !== fonte) return 0;
  h.n = h.n || nome || '';
  h.loja = h.loja || loja;
  h.fonteK = fonte;
  if (!h.diasK) h.diasK = {};
  let n = 0;
  for (const [d, v] of Object.entries(diasMin)) {
    if (d < corte || d >= hoje || !Number.isFinite(v) || v <= 0) continue;
    h.diasK[d] = Math.round(v * 100) / 100;
    n++;
  }
  h.extEm = new Date().toISOString();
  _hist[id] = h;
  return n;
}

/** Produtos de uma loja que conhecemos (vitrine, captura e serie), com a ultima vez vistos. */
export function produtosConhecidosDaLoja(loja) {
  const mapa = new Map();
  const por = (id, nome, origem) => {
    id = String(id || '');
    if (!id || mapa.has(id)) return;
    const h = _hist[id];
    const dias = Object.keys(h?.dias || {}).sort();
    mapa.set(id, { id, nome: nome || h?.n || '', origem, extEm: h?.extEm || null,
                   precoAtual: h?.ult?.preco ?? null,
                   vistoEm: h?.ult?.em || (dias.length ? dias[dias.length - 1] : null) });
  };
  for (const i of listarVitrine()) if (i.loja === loja) por(i.asin, i.nome, i.origemSemeadura || 'vitrine');
  for (const i of Object.values(_capt)) if (i.loja === loja) por(i.asin, i.nome, 'captura');
  for (const [id, h] of Object.entries(_hist)) if (h.loja === loja) por(id, h.n, 'serie');
  return [...mapa.values()];
}

// ── REFERENCIA LONGA DO KEEPA ───────────────────────────────────────────────
// Fica num mapa proprio (_refK, persistido em ARQ_REF) e e pendurada no objeto
// da serie (h.refK, so em memoria) para as linhas de preco lerem sem o ASIN.
let _refTimer = null;
function agendarGravarRef() {
  if (_refTimer) return;
  _refTimer = setTimeout(() => { _refTimer = null; gravar(ARQ_REF, _refK); }, 60000);
  if (_refTimer.unref) _refTimer.unref();
}
function pendurarRefs() {
  for (const [asin, r] of Object.entries(_refK)) if (_hist[asin]) _hist[asin].refK = r;
}
function carregarRefs(bruto) {
  _refK = (bruto && typeof bruto === 'object' && !Array.isArray(bruto)) ? bruto : {};
  pendurarRefs();
}
/** Chamado pelo keepa.js a cada produto importado: { m365, n365, lista }. */
export function registrarReferenciaLonga(asin, ref) {
  if (!asin || !ref) return false;
  const r = {
    m365: Number.isFinite(ref.m365) && ref.m365 > 0 ? Math.round(ref.m365 * 100) / 100 : null,
    n365: Number(ref.n365) || 0,
    lista: Number.isFinite(ref.lista) && ref.lista > 0 ? Math.round(ref.lista * 100) / 100 : null,
    em: new Date().toISOString(),
  };
  _refK[asin] = r;
  if (_hist[asin]) _hist[asin].refK = r;
  agendarGravarRef();
  return true;
}
export function referenciaLongaDe(asin) { return _refK[asin] || null; }

/** ASINs da Amazon que conhecemos (vitrine, captura e serie), com a marca de importado. */
export function asinsAmazonConhecidos() {
  const mapa = new Map();
  const por = (asin, nome, origem) => {
    if (!RE_ASIN_AMAZON.test(String(asin || '')) || mapa.has(asin)) return;
    const h = _hist[asin];
    mapa.set(asin, { asin, nome: nome || h?.n || '', origem, importadoEm: h?.keepaEm || null,
                     refEm: _refK[asin]?.em || null,
                     precoAtual: h?.ult?.preco ?? null, lidoEm: h?.ult?.em ?? null });
  };
  for (const i of listarVitrine()) if (i.loja === 'Amazon') por(i.asin, i.nome, i.origemSemeadura || 'vitrine');
  for (const i of Object.values(_capt)) if (i.loja === 'Amazon') por(i.asin, i.nome, 'captura');
  for (const [asin, h] of Object.entries(_hist)) if (h.loja === 'Amazon') por(asin, h.n, 'serie');
  return [...mapa.values()];
}

/** Gancho do keepa.js: ASIN novo da Amazon entrou na vigilancia de captura. */
export function definirGanchoCaptura(fn) { _ganchoCaptura = typeof fn === 'function' ? fn : null; }

/** Dias (nossos + Keepa) do produto: o nosso vence no mesmo dia. */
function diasDoProduto(h) {
  if (!h) return {};
  return h.diasK ? { ...h.diasK, ...(h.dias || {}) } : (h.dias || {});
}

// ── VIGILANCIA DE CAPTURA ───────────────────────────────────────────────────
let _captTimer = null;
function agendarGravarCapt() {
  if (_captTimer) return;
  _captTimer = setTimeout(() => { _captTimer = null; gravar(ARQ_CAPT, _capt); }, 60000);
  if (_captTimer.unref) _captTimer.unref();
}

function vigiarProdutoCapturado({ asin, loja, nome, url }) {
  const cc = _cfg.vigilancia?.captura;
  if (!_cfg.vigilancia?.ativo || !cc?.ativo || !asin) return false;
  if (!cc.lojas.includes(loja) || !_cfg.varredura.lojas.includes(loja)) return false;
  if (loja === 'Amazon' && !ehItemAmazon({ asin, loja })) return false;
  if (itemVitrine(asin)) return false;     // ja vigiado pela vitrine
  const agora = new Date().toISOString();
  const ex = _capt[asin];
  if (ex) {
    ex.capturadoEm = agora;
    ex.capturas = (ex.capturas || 1) + 1;
    if (nome) ex.nome = String(nome).slice(0, 120);
    if (url && !ex.url) ex.url = url;
    agendarGravarCapt();
    return false;
  }
  if (Object.keys(_capt).length >= cc.maximo && !expurgarCaptura({ forcar: 1 })) return false;
  _capt[asin] = { asin, loja, nome: String(nome || '').slice(0, 120), url: url || '',
                  criadoEm: agora, capturadoEm: agora, capturas: 1, origemSemeadura: 'captura' };
  agendarGravarCapt();
  try { if (_ganchoCaptura) _ganchoCaptura(asin, loja); } catch (e) { /* gancho nunca segura captura */ }
  return true;
}

export function expurgarCaptura({ forcar = 0 } = {}) {
  const cc = _cfg.vigilancia?.captura;
  const limite = Date.now() - (cc?.expurgoDias ?? 30) * 86400000;
  const lista = Object.values(_capt)
    .map(i => ({ i, q: Date.parse(i.capturadoEm || i.criadoEm || 0) || 0 }))
    .sort((a, b) => a.q - b.q);
  const alvos = forcar ? lista.slice(0, forcar) : lista.filter(x => x.q < limite);
  for (const { i } of alvos) delete _capt[i.asin];
  // Produto que entrou na vitrine (foi divulgado) sai daqui: a vitrine assume.
  let migrados = 0;
  for (const asin of Object.keys(_capt)) if (itemVitrine(asin)) { delete _capt[asin]; migrados++; }
  if (alvos.length || migrados) agendarGravarCapt();
  return alvos.length;
}

export function estadoCaptura() {
  const itens = Object.values(_capt);
  const porLoja = {};
  for (const i of itens) porLoja[i.loja] = (porLoja[i.loja] || 0) + 1;
  return { total: itens.length, porLoja, config: _cfg.vigilancia?.captura || null };
}

/**
 * Restaura do repo os shards da janela. Necessario porque nome dinamico nao
 * entra na varredura do boot do sync — num volume novo do Railway, a primeira
 * gravacao do mes sobrescreveria a serie que ja esta no GitHub.
 */
export async function restaurarShardsDePrecos(meses = null) {
  const alvos = mesesNaJanela(meses);
  let ok = 0;
  for (const m of alvos) {
    if (await baixarArquivoDoGitHub(nomeShard(m))) ok++;
  }
  for (const m of [...alvos].reverse()) {
    const d = ler(nomeShard(m), null);
    if (d) fundirShard(m, d);
  }
  // Keepa e captura (20/11/2026): nomes dinamicos/novos, mesmo motivo.
  for (const fonte of Object.keys(FONTES_EXTERNAS)) {
    for (const m of alvos) {
      if (await baixarArquivoDoGitHub(nomeShardExterno(m, fonte))) {
        const k = ler(nomeShardExterno(m, fonte), null);
        if (k) fundirShardKeepa(m, k, fonte);
      }
    }
  }
  if (!Object.keys(_capt).length && await baixarArquivoDoGitHub(ARQ_CAPT)) {
    const cp = ler(ARQ_CAPT, {});
    if (cp && typeof cp === 'object' && !Array.isArray(cp)) _capt = cp;
  }
  if (!Object.keys(_refK).length && await baixarArquivoDoGitHub(ARQ_REF)) carregarRefs(ler(ARQ_REF, {}));
  else pendurarRefs();
  podarHistorico();
  console.log('[PRECOS] Shards restaurados — ' + ok + ' de ' + alvos.length + ' mes(es) ('
    + alvos.join(', ') + '), ' + Object.keys(_hist).length + ' produto(s) com serie.');
  return { meses: alvos, baixados: ok, produtos: Object.keys(_hist).length };
}

// Calibragem unica das regras (06/12/2026, aprovado pelo Davi): queda minima
// 12% -> 10% no padrao e no Infantil (Bebidas e Ferramentas seguem em 15%).
// Roda uma vez por volume; o campo calibragemRegras fica gravado e a config
// editada pela rota depois disso nao e sobrescrita.
const CALIBRAGEM_REGRAS = '2026-12-06';

export function carregarMonitorPrecos() {
  _cfg    = estruturarCfg(ler(ARQ_CFG, {}));
  if (_cfg.calibragemRegras !== CALIBRAGEM_REGRAS) {
    const _pad = _cfg.regras.padrao;
    _pad.quedaMinPct = Math.min(Number(_pad.quedaMinPct), 10);
    const _inf = _cfg.regras.porNicho?.infantil;
    if (_inf && Number(_inf.quedaMinPct) > 10) _inf.quedaMinPct = 10;
    _cfg.calibragemRegras = CALIBRAGEM_REGRAS;
    try { gravar(ARQ_CFG, _cfg); }
    catch (e) { console.warn('[PRECOS] Falha ao gravar a calibragem ' + CALIBRAGEM_REGRAS + ':', e.message); }
    console.log('[PRECOS] Calibragem ' + CALIBRAGEM_REGRAS + ' aplicada — queda minima padrao '
      + _pad.quedaMinPct + '%, infantil ' + (_inf?.quedaMinPct !== undefined ? _inf.quedaMinPct + '%' : 'herda o padrao') + '.');
  }
  _hist   = {};
  // Shards do disco primeiro (do mais antigo para o mais novo), depois a
  // migracao do arquivo unico para quem ainda nao rodou esta versao.
  for (const m of [...mesesNaJanela()].reverse()) {
    const d = ler(nomeShard(m), null);
    if (d) fundirShard(m, d);
  }
  if (!Object.keys(_hist).length) migrarHistoricoUnico();
  for (const fonte of Object.keys(FONTES_EXTERNAS)) {
    for (const m of [...mesesNaJanela()].reverse()) {
      const k = ler(nomeShardExterno(m, fonte), null);
      if (k) fundirShardKeepa(m, k, fonte);
    }
  }
  podarHistorico();
  carregarRefs(ler(ARQ_REF, {}));
  _capt   = ler(ARQ_CAPT, {});
  if (!_capt || typeof _capt !== 'object' || Array.isArray(_capt)) _capt = {};
  _epc    = ler(ARQ_EPC, { produtos: {} });
  _estado = { ..._estado, ...ler(ARQ_ESTADO, {}) };
  if (!Array.isArray(_estado.fila)) _estado.fila = [];
  if (!Array.isArray(_estado.historicoDisparos)) _estado.historicoDisparos = [];
  if (!_estado.avisados || typeof _estado.avisados !== 'object') _estado.avisados = {};
  if (!_estado.cotas || typeof _estado.cotas !== 'object') _estado.cotas = { dia: null, porLoja: {}, porNicho: {} };
  console.log('[PRECOS] Monitor carregado — ' + Object.keys(_hist).length + ' produto(s) com serie, '
    + _estado.fila.length + ' na fila, modo ' + _cfg.modo + (_cfg.ativo ? '' : ' (desligado)') + '.');
  return _cfg;
}

// Merge por secao com validacao: config gravada por uma versao anterior nunca
// derruba um campo novo, e valor torto vindo do painel cai no padrao em vez de
// virar excecao no meio de um envio.
function estruturarCfg(bruto) {
  const b = (bruto && typeof bruto === 'object') ? bruto : {};
  const out = clonar(CFG_PADRAO);

  out.ativo = b.ativo === true;
  out.modo  = ['off', 'sombra', 'on'].includes(b.modo) ? b.modo : CFG_PADRAO.modo;
  if (typeof b.calibragemRegras === 'string') out.calibragemRegras = b.calibragemRegras;
  if (typeof b.calibragemCafe === 'string') out.calibragemCafe = b.calibragemCafe;

  const v = b.varredura || {};
  out.varredura.intervaloMin = limitar(v.intervaloMin, 15, 720, CFG_PADRAO.varredura.intervaloMin);
  out.varredura.lote         = limitar(v.lote, 1, 100, CFG_PADRAO.varredura.lote);
  out.varredura.pausaMs      = limitar(v.pausaMs, 200, 20000, CFG_PADRAO.varredura.pausaMs);
  out.varredura.lojas = Array.isArray(v.lojas)
    ? v.lojas.filter(l => LOJAS_MONITORAVEIS_PRECO.includes(l))
    : CFG_PADRAO.varredura.lojas.slice();
  out.varredura.quenteDias     = limitar(v.quenteDias, 1, 365, CFG_PADRAO.varredura.quenteDias);
  out.varredura.friaCadaDias   = limitar(v.friaCadaDias, 1, 30, CFG_PADRAO.varredura.friaCadaDias);
  out.varredura.maximoVigiados = limitar(v.maximoVigiados, 50, 20000, CFG_PADRAO.varredura.maximoVigiados);

  const vg = b.vigilancia || {};
  out.vigilancia.ativo       = vg.ativo !== false;
  out.vigilancia.expurgoDias = limitar(vg.expurgoDias, 1, 730, CFG_PADRAO.vigilancia.expurgoDias);
  const vc = vg.captura || {}, pc = CFG_PADRAO.vigilancia.captura;
  out.vigilancia.captura = {
    ativo: vc.ativo !== false,
    lojas: Array.isArray(vc.lojas) ? vc.lojas.filter(l => LOJAS_MONITORAVEIS_PRECO.includes(l)) : pc.lojas.slice(),
    expurgoDias: limitar(vc.expurgoDias, 1, 365, pc.expurgoDias),
    diariaDias: limitar(vc.diariaDias, 0, 90, pc.diariaDias),
    maximo: limitar(vc.maximo, 0, 20000, pc.maximo),
    porRodada: limitar(vc.porRodada, 10, 5000, pc.porRodada),
    geraCandidato: vc.geraCandidato === true,
  };
  const ln = b.linhas || {}, pl = CFG_PADRAO.linhas;
  out.linhas = {};
  for (const k of Object.keys(pl)) out.linhas[k] = limitar(ln[k], 0, 100, pl[k]);

  const p = b.publicacao || {};
  const jan = Array.isArray(p.janelas)
    ? p.janelas.filter(j => hhmmParaMin(j?.inicio) !== null && hhmmParaMin(j?.fim) !== null)
               .map(j => ({ inicio: j.inicio, fim: j.fim }))
    : [];
  out.publicacao.janelas = jan.length ? jan : clonar(CFG_PADRAO.publicacao.janelas);
  out.publicacao.intervaloMin = limitar(p.intervaloMin, 1, 1440, CFG_PADRAO.publicacao.intervaloMin);
  out.publicacao.aplicarCupom = p.aplicarCupom !== false;
  out.publicacao.considerarCupom = p.considerarCupom !== false;
  out.publicacao.cotaPorLoja  = mapaNumerico(p.cotaPorLoja,  CFG_PADRAO.publicacao.cotaPorLoja,  0, 500);
  out.publicacao.cotaPorNicho = mapaNumerico(p.cotaPorNicho, CFG_PADRAO.publicacao.cotaPorNicho, 0, 500);
  out.publicacao.cotaRadar = limitar(p.cotaRadar, 0, 100, CFG_PADRAO.publicacao.cotaRadar);
  out.publicacao.cupomSemPatamarPct = limitar(p.cupomSemPatamarPct, 0, 100, CFG_PADRAO.publicacao.cupomSemPatamarPct);

  const cu = p.curado || {};
  out.publicacao.curado.intervaloMin = limitar(cu.intervaloMin, 0, 1440, CFG_PADRAO.publicacao.curado.intervaloMin);
  out.publicacao.curado.espelharGeralPct = limitar(cu.espelharGeralPct, 0, 100, CFG_PADRAO.publicacao.curado.espelharGeralPct);
  out.publicacao.curado.espelhoRespeitaCota = cu.espelhoRespeitaCota !== false;

  const cr = b.curadoria || {};
  const lista = (arr, campo) => Array.isArray(arr) ? arr.filter(x => x && String(x[campo] || '').trim()).slice(0, 500) : [];
  out.curadoria.termosEvitados   = lista(cr.termosEvitados, 'termo');
  out.curadoria.produtosEvitados = lista(cr.produtosEvitados, 'asin');
  out.curadoria.lojasEvitadas    = lista(cr.lojasEvitadas, 'loja');
  out.curadoria.recusas          = Array.isArray(cr.recusas) ? cr.recusas.slice(0, 300) : [];

  const av = b.avisos || {};
  out.avisos.candidatos    = av.candidatos !== false;
  out.avisos.cooldownHoras = limitar(av.cooldownHoras, 1, 720, CFG_PADRAO.avisos.cooldownHoras);
  out.avisos.previas       = limitar(av.previas, 0, 15, CFG_PADRAO.avisos.previas);
  out.avisos.cards         = av.cards !== false;
  out.avisos.cardTtlHoras  = limitar(av.cardTtlHoras, 1, 48, CFG_PADRAO.avisos.cardTtlHoras);

  const sl = b.selo || {};
  out.selo.ativo       = sl.ativo !== false;
  out.selo.minDias     = limitar(sl.minDias, 7, 120, CFG_PADRAO.selo.minDias);
  out.selo.minLeituras = limitar(sl.minLeituras, 3, 120, CFG_PADRAO.selo.minLeituras);
  out.selo.queda            = sl.queda !== false;
  out.selo.quedaMinPct      = limitar(sl.quedaMinPct, 5, 90, CFG_PADRAO.selo.quedaMinPct);
  out.selo.quedaMinLeituras = limitar(sl.quedaMinLeituras, 3, 60, CFG_PADRAO.selo.quedaMinLeituras);

  const dz = b.desempenho || {};
  const sem = dz.semear || {}, sc = dz.score || {};
  out.desempenho.semear.ativo      = sem.ativo === true;
  out.desempenho.semear.epcMin     = limitar(sem.epcMin, 0, 1000, CFG_PADRAO.desempenho.semear.epcMin);
  out.desempenho.semear.cliquesMin = limitar(sem.cliquesMin, 1, 100000, CFG_PADRAO.desempenho.semear.cliquesMin);
  out.desempenho.semear.maximo     = limitar(sem.maximo, 0, 5000, CFG_PADRAO.desempenho.semear.maximo);
  out.desempenho.semear.porRodada  = limitar(sem.porRodada, 1, 500, CFG_PADRAO.desempenho.semear.porRodada);
  out.desempenho.iscas = Array.isArray(dz.iscas)
    ? [...new Set(dz.iscas.map(x => String(x || '').trim()).filter(Boolean))]
    : CFG_PADRAO.desempenho.iscas.slice();
  out.desempenho.score.pesoEpc         = limitar(sc.pesoEpc, 0, 100, CFG_PADRAO.desempenho.score.pesoEpc);
  out.desempenho.score.epcVeto         = limitar(sc.epcVeto, 0, 1000, CFG_PADRAO.desempenho.score.epcVeto);
  out.desempenho.score.cliquesParaVeto = limitar(sc.cliquesParaVeto, 0, 100000, CFG_PADRAO.desempenho.score.cliquesParaVeto);

  const r = b.regras || {};
  out.regras.padrao = estruturarRegra(r.padrao, CFG_PADRAO.regras.padrao);
  out.regras.porNicho = {};
  if (r.porNicho && typeof r.porNicho === 'object') {
    for (const [nicho, regra] of Object.entries(r.porNicho)) {
      const id = String(nicho || '').trim();
      if (!id) continue;
      // Sobrescrita PARCIAL: o painel manda so o que o operador mexeu, e o resto
      // continua herdando o padrao mesmo depois que o padrao mudar.
      const parcial = {};
      for (const k of Object.keys(CFG_PADRAO.regras.padrao)) {
        if (regra && regra[k] !== undefined && regra[k] !== null && regra[k] !== '') parcial[k] = regra[k];
      }
      if (Object.keys(parcial).length) out.regras.porNicho[id] = estruturarRegra(parcial, {}, true);
    }
  }

  const fd = b.filtroDisparo || {};
  out.filtroDisparo.modo  = ['off', 'sombra', 'ativo'].includes(fd.modo) ? fd.modo : CFG_PADRAO.filtroDisparo.modo;
  out.filtroDisparo.vetar = ['falsoDesconto', 'semQuedaReal'].includes(fd.vetar) ? fd.vetar : CFG_PADRAO.filtroDisparo.vetar;
  out.filtroDisparo.listas = typeof fd.listas === 'boolean' ? fd.listas : CFG_PADRAO.filtroDisparo.listas;
  const vpn = (fd.vetarPorNicho && typeof fd.vetarPorNicho === 'object') ? fd.vetarPorNicho : CFG_PADRAO.filtroDisparo.vetarPorNicho;
  out.filtroDisparo.vetarPorNicho = {};
  for (const [n, v] of Object.entries(vpn || {})) {
    if (String(n).trim() && ['falsoDesconto', 'semQuedaReal'].includes(v)) out.filtroDisparo.vetarPorNicho[String(n).trim()] = v;
  }
  out.filtroDisparo.pisoPorNicho = {};
  const _pisos = (fd.pisoPorNicho && typeof fd.pisoPorNicho === 'object') ? fd.pisoPorNicho : CFG_PADRAO.filtroDisparo.pisoPorNicho;
  for (const [n, v] of Object.entries(_pisos || {})) {
    const num = Number(v);
    if (String(n).trim() && Number.isFinite(num) && num >= 0 && num <= 50) out.filtroDisparo.pisoPorNicho[String(n).trim()] = num;
  }

  const tq = b.travaQueda || {};
  out.travaQueda.ativo   = tq.ativo !== false;
  out.travaQueda.pct     = limitar(tq.pct, 20, 95, CFG_PADRAO.travaQueda.pct);
  out.travaQueda.minDias = limitar(tq.minDias, 1, 90, CFG_PADRAO.travaQueda.minDias);
  return out;
}

function estruturarRegra(bruto, base, parcial = false) {
  const b = (bruto && typeof bruto === 'object') ? bruto : {};
  const out = parcial ? {} : { ...base };
  const num = (k, min, max) => {
    if (b[k] === undefined || b[k] === null || b[k] === '') return;
    const n = Number(b[k]);
    if (Number.isFinite(n)) out[k] = Math.min(max, Math.max(min, n));
  };
  num('quedaMinPct', 0, 95);
  num('quedaMinReais', 0, 100000);
  num('quedaMinReaisPct', 0, 95);
  num('toleranciaMinimoPct', 0, 30);
  num('maturidadeMinDias', 0, 365);
  num('precoMin', 0, 1000000);
  num('precoMax', 0, 1000000);
  num('reenvioMinDias', 0, 365);
  num('reenvioMesmoPrecoDias', 0, 365);
  if (b.exigirMinimo90d !== undefined) out.exigirMinimo90d = b.exigirMinimo90d === true;
  if (b.exigirDisponivel !== undefined) out.exigirDisponivel = b.exigirDisponivel === true;
  return out;
}

function limitar(v, min, max, padrao) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : padrao;
}

function mapaNumerico(bruto, padrao, min, max) {
  if (!bruto || typeof bruto !== 'object') return clonar(padrao);
  const out = {};
  for (const [k, v] of Object.entries(bruto)) {
    const chave = String(k || '').trim();
    if (!chave) continue;
    const n = Number(v);
    if (Number.isFinite(n)) out[chave] = Math.min(max, Math.max(min, Math.round(n)));
  }
  return Object.keys(out).length ? out : clonar(padrao);
}

export function configMonitorPrecos() { return _cfg; }

export function salvarConfigMonitorPrecos(parcial = {}) {
  const antes = _cfg;
  _cfg = estruturarCfg({ ..._cfg, ...parcial });
  gravar(ARQ_CFG, _cfg);
  if (antes.varredura.intervaloMin !== _cfg.varredura.intervaloMin || antes.ativo !== _cfg.ativo) {
    reprogramarVarredura();
  }
  console.log('[PRECOS] Config salva — modo ' + _cfg.modo + ', ativo=' + _cfg.ativo
    + ', varredura a cada ' + _cfg.varredura.intervaloMin + ' min.');
  return _cfg;
}

// ── SERIE DE PRECOS ──────────────────────────────────────────────────────────
// Um ponto por DIA por produto (o menor visto no dia), nao um por leitura. Com
// 8 leituras/dia e 200 produtos, guardar tudo daria ~2 MB de serie em 90 dias
// e a Contents API para de devolver arquivo acima de ~1 MB — a restauracao
// pos-deploy morreria em silencio. O minimo diario e o que o gatilho usa.
function registrarPreco(asin, { nome, loja, preco, precoDe, disponivel, precoEfetivo, itemId, origem = 'leitura' }) {
  if (!asin) return null;
  if (!Number.isFinite(preco) || preco <= 0) return null;
  const dia = diaSP();
  const h = _hist[asin] || { n: '', loja: '', dias: {}, diasEf: {}, diasDe: {}, ult: null };
  if (!h.diasEf) h.diasEf = {};      // serie nova: historico antigo nao tem
  if (!h.diasDe) h.diasDe = {};
  h.n = nome || h.n;
  h.loja = loja || h.loja;
  const antes = h.dias[dia];
  h.dias[dia] = (h.dias[dia] === undefined) ? preco : Math.min(h.dias[dia], preco);

  // ORIGEM DO PONTO (20/11/2026): captura = preco do momento em que alguem
  // postou o produto (quase sempre promocao); leitura = varredura nossa. So o
  // dia que teve captura guarda os dois minimos separados (diasC e diasL); no
  // dia sem captura, h.dias ja e a leitura.
  if (origem === 'captura') {
    if (!h.diasC) h.diasC = {};
    if (!h.diasL) h.diasL = {};
    if (h.diasC[dia] === undefined && antes !== undefined && h.diasL[dia] === undefined) h.diasL[dia] = antes;
    h.diasC[dia] = (h.diasC[dia] === undefined) ? preco : Math.min(h.diasC[dia], preco);
  } else if (h.diasC && h.diasC[dia] !== undefined) {
    if (!h.diasL) h.diasL = {};
    h.diasL[dia] = (h.diasL[dia] === undefined) ? preco : Math.min(h.diasL[dia], preco);
  }

  // SERIE DO 'DE': o preco de tabela que a loja anuncia. Guardado para medir,
  // ao longo do tempo, o quanto o de->por das nossas ofertas e real — que e a
  // conta que decide o piso de desconto. Aqui vale o MAIOR do dia, ao contrario
  // das outras series: o 'de' e o teto anunciado, e pegar o minimo esconderia
  // justamente a inflacao que se quer enxergar.
  if (Number.isFinite(precoDe) && precoDe > 0) {
    h.diasDe[dia] = (h.diasDe[dia] === undefined) ? precoDe : Math.max(h.diasDe[dia], precoDe);
  }

  // SERIE EFETIVA: preco depois do melhor cupom vigente da loja naquele momento.
  // Gravada SEMPRE, mesmo sem cupom (quando ef === preco) — se so registrasse os
  // dias com cupom, a mediana sairia calculada apenas sobre dias descontados e
  // toda comparacao ficaria enviesada para baixo.
  const ef = Number.isFinite(precoEfetivo) && precoEfetivo > 0 ? Math.min(precoEfetivo, preco) : preco;
  h.diasEf[dia] = (h.diasEf[dia] === undefined) ? ef : Math.min(h.diasEf[dia], ef);

  const _agoraIso = new Date().toISOString();
  h.ult = { preco, precoDe: precoDe ?? null, disponivel: disponivel !== false,
            precoEfetivo: ef, em: _agoraIso,
            // Ultima leitura NOSSA (nao captura): e o que a camada da vigilancia
            // de captura olha para decidir se ja leu hoje.
            leituraEm: origem === 'captura' ? (h.ult?.leituraEm || null) : _agoraIso };
  // ML catalogo: a oferta de onde saiu o preco (o painel abre /p/ com
  // pdp_filters nela, como a mensagem enviada — sem isso cai em "ver opcoes").
  if (itemId) h.ult.itemId = String(itemId);

  // Poda: dias fora do horizonte saem do arquivo.
  const corte = diaSP(Date.now() - DIAS_RETENCAO * 86400000);
  for (const d of Object.keys(h.dias))   if (d < corte) delete h.dias[d];
  for (const d of Object.keys(h.diasEf)) if (d < corte) delete h.diasEf[d];
  for (const d of Object.keys(h.diasDe)) if (d < corte) delete h.diasDe[d];
  for (const d of Object.keys(h.diasC || {})) if (d < corte) delete h.diasC[d];
  for (const d of Object.keys(h.diasL || {})) if (d < corte) delete h.diasL[d];

  _hist[asin] = h;
  return h;
}

// ── PRODUTO SEM OFERTA ───────────────────────────────────────────────────────
// A loja respondeu, mas sem preco: produto esgotado ou retirado ("Nao
// disponivel" na pagina). registrarPreco ignora leitura sem preco — e a ultima
// leitura BOA seguia valendo como "preco de agora": a montagem de lista mostrava
// "agora R$ 86,28" (e ate veredito de mais barato) para um produto que a loja
// nao vende ha dias. Aqui o preco antigo e o seu carimbo (em) ficam intactos,
// para o operador saber quanto custava e quando; so a disponibilidade muda.
// A proxima leitura com preco passa por registrarPreco e limpa a marca.
function carimboUlt(u) {
  if (!u) return '';
  // A falha so conta como carimbo depois de confirmada (2+ seguidas): com uma
  // so, o item da camada fria precisa ser retentado logo, nao em friaCadaDias.
  const a = String(u.em || ''), b = String(u.semOfertaEm || '');
  const f = (u.falhasSeguidas || 0) >= LEITURA_FALHAS_MIN ? String(u.falhaEm || '') : '';
  return [a, b, f].sort().pop();
}

// ── LEITURA QUE FALHOU ───────────────────────────────────────────────────────
// A loja nao respondeu sobre o produto (Shopee: fora do catalogo de afiliados;
// ML: API sem oferta e sem pagina; erro da chamada daquele item). Antes so
// contava falha na rodada e a ultima leitura BOA seguia como "agora" para
// sempre — a montagem de disparo mostrava "inedito · agora R$ 389,91 (lido
// 17/10)" para produto que a loja nao vende mais (01/11/2026). Aqui o preco e o
// carimbo (em) ficam intactos; so se anota a falha, com contagem seguida. A
// proxima leitura com preco (registrarPreco) ou sem oferta limpa a marca.
// Quem decide se e "sem leitura confirmada" e o comparativo (falhas seguidas +
// idade da ultima leitura boa), para uma falha passageira nao derrubar nada.
export const LEITURA_FALHAS_MIN = 2;
export const LEITURA_VELHA_DIAS = 2;
function registrarFalhaLeitura(asin, { nome, loja, motivo } = {}) {
  if (!asin) return null;
  const agora = new Date().toISOString();
  const h = _hist[asin] || { n: '', loja: '', dias: {}, diasEf: {}, diasDe: {}, ult: null };
  h.n = h.n || nome || '';
  h.loja = h.loja || loja || '';
  const ant = h.ult || { preco: null, precoDe: null, precoEfetivo: null, em: null, disponivel: true };
  h.ult = {
    ...ant,
    falhaEm: agora,
    falhaDesde: ant.falhaDesde || agora,
    falhasSeguidas: (ant.falhasSeguidas || 0) + 1,
    falhaMotivo: String(motivo || 'leitura falhou').slice(0, 160),
  };
  _hist[asin] = h;
  return h;
}

/** A ultima leitura boa ainda vale como "preco de agora"? */
export function leituraNaoConfirmada(ult, agora = Date.now()) {
  if (!ult || !ult.falhaEm || ult.disponivel === false) return false;
  if ((ult.falhasSeguidas || 0) < LEITURA_FALHAS_MIN) return false;
  const boa = Date.parse(ult.em || 0) || 0;
  return !boa || (agora - boa) > LEITURA_VELHA_DIAS * 86400000;
}

// Falha que nao diz nada sobre o produto (credencial, configuracao da loja).
function falhaDeConfiguracao(msg) {
  return /nao configurad|credencia|SHOPEE_APP_ID|AMZ_CLIENT|loja sem leitura/i.test(String(msg || ''));
}

function registrarSemOferta(asin, { nome, loja, motivo } = {}) {
  if (!asin) return null;
  const agora = new Date().toISOString();
  const h = _hist[asin] || { n: '', loja: '', dias: {}, diasEf: {}, diasDe: {}, ult: null };
  h.n = h.n || nome || '';
  h.loja = h.loja || loja || '';
  const ant = h.ult || {};
  h.ult = {
    preco: ant.preco ?? null, precoDe: ant.precoDe ?? null, precoEfetivo: ant.precoEfetivo ?? null,
    em: ant.em || null,
    disponivel: false,
    semOfertaDesde: (ant.disponivel === false && ant.semOfertaDesde) ? ant.semOfertaDesde : agora,
    semOfertaEm: agora,
    semOfertaMotivo: motivo || 'loja respondeu sem preco',
  };
  _hist[asin] = h;
  return h;
}

/**
 * Porta de entrada para leituras vindas de FORA da varredura — hoje, a captura
 * de link em grupo monitorado, que ja buscou o preco na API da loja e pode
 * doar esse dado de graca.
 *
 * Vale para grupo dentro OU fora da janela de disparo: a janela protege o
 * DISPARO, nao a leitura. Ler 24h enche a serie com pontos intradiarios que a
 * varredura horaria sozinha nao pega.
 *
 * NAO enfileira candidato e NAO avalia gatilho: leitura e so leitura. Quem
 * decide disparo e a varredura, que roda com a regra completa.
 */
export function registrarLeituraPreco(asin, dados = {}) {
  if (!asin) return null;
  const { url = null, ...resto } = dados || {};
  const h = registrarPreco(String(asin), resto);
  if (h && resto.origem === 'captura') {
    try { vigiarProdutoCapturado({ asin: String(asin), loja: resto.loja, nome: resto.nome, url }); }
    catch (e) { console.warn('[PRECOS] Vigilancia de captura falhou para ' + asin + ':', e.message); }
  }
  if (h) gravarShardCorrente();
  return h;
}

/**
 * Ha quantos dias o preco nao fica tao baixo quanto `preco`?
 *
 * Anda para tras a partir de ONTEM (hoje ja pode conter o proprio preco atual)
 * ate achar um dia MAIS barato. X = dias entre aquele dia e hoje, menos um; sem
 * dia mais barato, X = idade da serie. Por dia vale o menor entre o preco e o
 * preco com cupom daquele dia — a comparacao mais dura possivel, para a frase
 * nunca prometer mais do que a serie mostra.
 */
const MS_DIA = 86400000;
function diffDias(a, b) { return Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / MS_DIA); }

export function diasComoMenorPreco(asin, preco) {
  const cfg = _cfg.selo;
  if (!cfg?.ativo || !Number.isFinite(preco) || preco <= 0) return null;
  const h0 = _hist[asin];
  if (!h0?.dias) return null;
  const h = { ...h0, dias: diasDoProduto(h0) };
  const hoje = diaSP();
  const val = d => {
    const a = h.dias[d], e = h.diasEf?.[d];
    return Number.isFinite(e) ? Math.min(a, e) : a;
  };
  const dias = Object.keys(h.dias).filter(d => d < hoje).sort().reverse();
  if (!dias.length) return null;

  let leituras = 0, x = null;
  for (const d of dias) {
    if (val(d) < preco - 0.005) { x = diffDias(d, hoje) - 1; break; }
    leituras++;
  }
  if (x === null) x = diffDias(dias[dias.length - 1], hoje);
  if (leituras < cfg.minLeituras || x < cfg.minDias) return null;
  return x;
}

/**
 * Percentual abaixo do preco habitual: preco de agora contra a mediana do preco
 * REAL dos ultimos 30 dias (hoje fora). null quando a serie e rala ou a queda
 * nao chega ao minimo. Alimenta o fallback do selo no template.
 */
export function quedaVsHabitual(asin, preco) {
  const cfg = _cfg.selo;
  if (!cfg?.ativo || cfg.queda === false || !Number.isFinite(preco) || preco <= 0) return null;
  const h0 = _hist[asin];
  if (!h0?.dias) return null;
  const h = { dias: diasDoProduto(h0) };
  const hoje = diaSP();
  const vals = Object.keys(h.dias)
    .filter(d => d < hoje && diffDias(d, hoje) <= 30)
    .map(d => h.dias[d]).filter(v => Number.isFinite(v) && v > 0);
  if (vals.length < (cfg.quedaMinLeituras ?? 7)) return null;
  const med = medianaDe(vals);
  if (!med) return null;
  const pct = Math.floor((1 - preco / med) * 100);
  return pct >= (cfg.quedaMinPct ?? 15) ? pct : null;
}

// ── EXPURGO DE LEITURA CONTAMINADA ───────────────────────────────────────────
// Tira da serie os dias cujo preco gravado e um valor que se provou falso
// (oferta suspeita no catalogo do ML). Sem isto a leitura ruim ficava para
// sempre como "menor preco de 90 dias" e puxava a mediana para baixo: produto
// que voltasse ao preco normal pareceria caro, e o falso viraria referencia.
//   preco  valor exato a remover (tolerancia de 1 centavo)   } ao menos um
//   dias   lista de dias 'AAAA-MM-DD' a remover               } dos dois
// So olha os ultimos 'janelaDias' (padrao 14): contaminacao e coisa recente, e
// um preco igual de meses atras e historia, nao erro. Se a ultima leitura era o
// valor expurgado, ela volta para o ultimo dia bom que sobrou.
export function expurgarLeiturasDaSerie(asin, { preco = null, dias = null, janelaDias = 14, gravarAgora = true } = {}) {
  const h = _hist[asin];
  if (!h?.dias) return { ok: false, erro: 'sem serie para este produto', removidos: [] };
  const p = Number(preco);
  const temPreco = Number.isFinite(p) && p > 0;
  const lista = Array.isArray(dias) ? new Set(dias.map(String)) : null;
  if (!temPreco && !lista) return { ok: false, erro: 'informe preco ou dias', removidos: [] };
  const corte = diaSP(Date.now() - Math.max(1, Number(janelaDias) || 14) * 86400000);
  const removidos = [];
  for (const d of Object.keys(h.dias).sort()) {
    if (d < corte) continue;
    if (lista && !lista.has(d)) continue;
    if (temPreco && Math.abs(h.dias[d] - p) > 0.011) continue;
    removidos.push({ d, v: h.dias[d] });
    delete h.dias[d];
    if (h.diasEf) delete h.diasEf[d];
    if (h.diasDe) delete h.diasDe[d];
    if (h.diasC) delete h.diasC[d];
    if (h.diasL) delete h.diasL[d];
  }
  if (!removidos.length) return { ok: true, removidos };
  const eraUlt = h.ult && removidos.some(r => Math.abs(Number(h.ult.preco) - r.v) <= 0.011);
  if (eraUlt) {
    const ultimoBom = Object.keys(h.dias).sort().pop();
    h.ult = ultimoBom
      ? { preco: h.dias[ultimoBom], precoDe: h.diasDe?.[ultimoBom] ?? null, disponivel: true,
          precoEfetivo: h.diasEf?.[ultimoBom] ?? h.dias[ultimoBom], em: ultimoBom + 'T15:00:00.000Z' }
      : null;
  }
  console.log('[PRECOS] Expurgo — ' + asin + ': ' + removidos.length + ' leitura(s) removida(s) da serie ('
    + removidos.map(r => r.d.slice(5) + ' R$ ' + r.v).join(', ') + ').');
  if (gravarAgora) {
    // O mes corrente sempre; mes fechado so se algum dia removido era dele.
    const meses = new Set([mesSP(), ...removidos.map(r => mesDoDia(r.d))]);
    for (const m of meses) gravar(nomeShard(m), serializarShard(m));
  }
  return { ok: true, removidos };
}

// ── TRAVA DE QUEDA ANORMAL ───────────────────────────────────────────────────
// Ver CFG_PADRAO.travaQueda. Compara o preco de ETIQUETA (sem cupom) com a
// mediana de 30 dias: o que se desconfia e da leitura do preco, e o cupom e um
// desconto conhecido que nao diz nada sobre ela.
export function quedaAnormal({ asin, preco }) {
  const cfg = _cfg.travaQueda || CFG_PADRAO.travaQueda;
  const base = { anormal: false, limitePct: cfg.pct };
  const p = Number(preco);
  if (cfg.ativo === false || !asin || !Number.isFinite(p) || p <= 0) return base;
  const st = estatisticas(String(asin));
  if (!st || !(st.dias >= cfg.minDias) || !Number.isFinite(st.mediana30) || st.mediana30 <= 0) return base;
  const quedaPct = Math.round((1 - p / st.mediana30) * 1000) / 10;
  return { ...base, anormal: quedaPct >= cfg.pct, quedaPct, mediana30: st.mediana30, diasSerie: st.dias };
}

/** Estatisticas da serie de um produto. Base de toda decisao de disparo. */
function medianaDe(v) {
  if (!v.length) return null;
  const o = [...v].sort((a, b) => a - b);
  return o.length % 2 ? o[(o.length - 1) / 2] : (o[o.length / 2 - 1] + o[o.length / 2]) / 2;
}

export function estatisticas(asin) {
  return estatisticasDeSerie(_hist[asin], _hist[asin]?.ult || null);
}

/**
 * Mesma conta, qualquer serie: a do item ou a fundida do grupo. A ultima leitura
 * entra separada porque no grupo ela e a da LOJA que estamos julgando — o
 * historico e do produto, mas o preco de agora e de uma loja especifica.
 */
function estatisticasDeSerie(h, ult) {
  if (!h || !h.dias) return null;
  const hoje = Date.now();
  const corte30 = diaSP(hoje - 30 * 86400000);
  const corte90 = diaSP(hoje - 90 * 86400000);

  const pares = Object.entries(diasDoProduto(h)).sort((a, b) => a[0] < b[0] ? -1 : 1);
  const v30 = pares.filter(([d]) => d >= corte30).map(([, v]) => v);
  const v90 = pares.filter(([d]) => d >= corte90).map(([, v]) => v);
  if (!v90.length) return null;

  // Estatistica da serie EFETIVA (com cupom). Produto monitorado antes desta
  // camada nao tem diasEf: devolve null e o gatilho por cupom simplesmente nao
  // opina ate a serie encher — ausencia de dado nao pode virar sinal.
  const paresEf = Object.entries(h.diasEf || {}).sort((a, b) => a[0] < b[0] ? -1 : 1);
  const e30 = paresEf.filter(([d]) => d >= corte30).map(([, v]) => v);
  const e90 = paresEf.filter(([d]) => d >= corte90).map(([, v]) => v);

  const st = {
    dias: pares.length,
    diasRecentes: v90.length,
    min90: Math.min(...v90),
    max90: Math.max(...v90),
    mediana30: medianaDe(v30),
    ultimo: ult?.preco ?? null,
    ultimoEm: ult?.em ?? null,
    primeiroDia: pares[0]?.[0] || null,
    efetivo: e90.length ? {
      dias: paresEf.length,
      min90: Math.min(...e90),
      mediana30: medianaDe(e30),
      ultimo: ult?.precoEfetivo ?? null,
    } : null,
    // DE->POR MEDIDO. Percentual do 'de' anunciado contra o preco realmente
    // praticado, dia a dia. E o numero que responde "o de-por das nossas
    // ofertas e real?" — a mediana de 30 dias aqui perto de zero significa que
    // aquele 'de' e etiqueta de vitrine, nao desconto.
    dePor: (() => {
      const paresDe = Object.entries(h.diasDe || {}).sort((a, b) => a[0] < b[0] ? -1 : 1);
      const pcts = paresDe
        .filter(([d]) => d >= corte90 && h.dias[d] > 0 && d in h.dias)
        .map(([d, de]) => 100 * (de - h.dias[d]) / de)
        .filter(x => Number.isFinite(x) && x >= 0);
      if (!pcts.length) return null;
      const p30 = paresDe
        .filter(([d]) => d >= corte30 && h.dias[d] > 0 && d in h.dias)
        .map(([d, de]) => 100 * (de - h.dias[d]) / de)
        .filter(x => Number.isFinite(x) && x >= 0);
      return { dias: pcts.length, mediana90: medianaDe(pcts),
               mediana30: p30.length ? medianaDe(p30) : null,
               max90: Math.max(...pcts) };
    })(),
  };
  // Series de 90 dias em ordem, para o recorde ESTRITO (minAntesDoPatamar).
  // Nao enumeraveis: o objeto de estatisticas sai em varias rotas e nao precisa
  // carregar a serie inteira no JSON.
  try { st.linhas = linhasDePreco(h); } catch (e) { st.linhas = null; }
  if (h.diasK) st.diasKeepa = Object.keys(h.diasK).length;
  Object.defineProperty(st, 'serie90', { value: pares.filter(([d]) => d >= corte90), enumerable: false });
  Object.defineProperty(st, 'serieEf90', { value: paresEf.filter(([d]) => d >= corte90), enumerable: false });
  return st;
}

/**
 * RECORDE ESTRITO (out/2026). Menor preco da serie de 90 dias ANTES do patamar
 * atual: descarta, a partir de hoje para tras, os dias em que o preco ja estava
 * igual ou abaixo de 'p' (e o mesmo patamar, nao historia) e pega o minimo do
 * que sobra. Recorde = 'p' abaixo disso.
 *
 * O min90 cru inclui o proprio dia de hoje, entao 'p <= min90' era verdade
 * sempre que o preco estivesse no fundo — inclusive EMPATANDO com uma oferta
 * que ja tinhamos mandado. Caso real: escada Mor a R$ 489,99 em 24/09, subiu
 * para R$ 667, voltou a R$ 489,99 em 03/10 e o card disse "menor preco em 90
 * dias". Pela regra estrita, so e recorde se ficar abaixo de R$ 489,99.
 */
function minAntesDoPatamar(pares, p) {
  if (!Array.isArray(pares) || !pares.length || !Number.isFinite(p)) return null;
  let i = pares.length - 1;
  while (i >= 0 && pares[i][1] <= p + 0.005) i--;
  if (i < 0) return null;
  let m = Infinity;
  for (let j = 0; j <= i; j++) if (Number.isFinite(pares[j][1]) && pares[j][1] < m) m = pares[j][1];
  return Number.isFinite(m) ? m : null;
}
function ehRecordeEstrito(pares, p) {
  const m = minAntesDoPatamar(pares, p);
  return m !== null && p < m - 0.005;
}

// ── SERIE DO PRODUTO (GRUPO DE LOJAS) ───────────────────────────────────────
/**
 * Funde as series dos itens de um grupo pegando, para cada dia, o MENOR preco
 * visto em qualquer loja. E a serie que um comparador usa: o historico do que o
 * cliente conseguiria pagar naquele dia, nao do que uma loja especifica cobrava.
 *
 * Isto muda o gatilho de forma essencial. Se a Amazon esta hoje a R$ 200 e o ML
 * estava ontem a R$ 190, o item da Amazon isolado parece estar no menor preco da
 * sua propria historia — mas o produto nao caiu, so trocou de loja. Comparando
 * contra a serie do grupo, esse falso positivo desaparece.
 */
function historicoDoGrupo(grupo) {
  const itens = itensDoGrupo(grupo);
  if (itens.length < 2) return null;
  const dias = {}, diasEf = {};
  for (const it of itens) {
    const h = _hist[it.asin];
    if (!h) continue;
    for (const [d, v] of Object.entries(h.dias || {})) {
      if (dias[d] === undefined || v < dias[d]) dias[d] = v;
    }
    for (const [d, v] of Object.entries(h.diasEf || {})) {
      if (diasEf[d] === undefined || v < diasEf[d]) diasEf[d] = v;
    }
  }
  return Object.keys(dias).length ? { dias, diasEf } : null;
}

/** Estatisticas contra as quais o item deve ser julgado: do grupo, se houver. */
function estatisticasParaGatilho(item) {
  const g = String(item?.grupo || '').trim();
  if (!g) return estatisticas(item.asin);
  const h = historicoDoGrupo(g);
  if (!h) return estatisticas(item.asin);
  return estatisticasDeSerie(h, _hist[item.asin]?.ult || null);
}

/** O item tem o melhor preco do seu grupo agora? So ele pode virar candidato —
 *  anunciar a loja mais cara de um produto que temos mais barato e indefensavel. */
function ehMelhorDoGrupo(item, precoAtual) {
  const g = String(item?.grupo || '').trim();
  if (!g) return true;
  const itens = itensDoGrupo(g);
  if (itens.length < 2) return true;
  for (const outro of itens) {
    if (outro.asin === item.asin) continue;
    const u = _hist[outro.asin]?.ult;
    if (!u || u.disponivel === false) continue;
    // Leitura velha nao derruba ninguem: loja que a varredura nao alcancou hoje
    // nao pode vetar a que foi lida agora.
    if (Date.now() - Date.parse(u.em || 0) > 6 * 3600000) continue;
    if (Number.isFinite(u.preco) && u.preco < precoAtual) return false;
  }
  return true;
}

export function historicoDe(asin) {
  const h = _hist[asin];
  if (!h) return null;
  return { asin, nome: h.n, loja: h.loja, ult: h.ult,
           serie: Object.entries(h.dias).sort((a, b) => a[0] < b[0] ? -1 : 1).map(([d, v]) => ({ d, v })),
           serieEfetiva: Object.entries(h.diasEf || {}).sort((a, b) => a[0] < b[0] ? -1 : 1).map(([d, v]) => ({ d, v })),
           serieCaptura: Object.entries(h.diasC || {}).sort((a, b) => a[0] < b[0] ? -1 : 1).map(([d, v]) => ({ d, v })),
           serieKeepa: Object.entries(h.diasK || {}).sort((a, b) => a[0] < b[0] ? -1 : 1).map(([d, v]) => ({ d, v })),
           stats: estatisticas(asin) };
}

// ── NICHO ────────────────────────────────────────────────────────────────────
// 'geral' e a ausencia de categoria confiavel, nao uma categoria de verdade —
// e o mesmo criterio que o roteamento por trilha ja usa.
// ignorarSemGeral: a curadoria de um nicho sem geral (cafe) nao vale para o
// filtro de disparo de ofertas de outras fontes — la a classificacao segue a do
// classificador (cafe/capsula = Bebidas), como antes do nicho existir.
function nichoDoProduto(item, titulo, { ignorarSemGeral = false } = {}) {
  // Nicho CURADO vence o classificador, sem discussao. Quem cadastrou o produto
  // escolheu ele para um grupo especifico — exigir que o classificador
  // redescubra isso pelo titulo joga fora o unico sinal que nao erra. E o que
  // faz uma "GSB 450 Bosch 13mm", que nao bate keyword nenhuma de ferramentas,
  // chegar no grupo de ferramentas.
  const curado = String(item?.nicho || '').trim();
  if (curado && !(ignorarSemGeral && nichoSemGeral(curado))) {
    return {
      nicho: curado,
      classificacao: { categoria: curado, confianca: 1, sinal: 'curadoria', nome: curado },
      confiavel: true,
      curado: true,
    };
  }
  const cls = classificarProduto({ titulo: titulo || item.nome, asin: item.asin, loja: item.loja });
  return {
    nicho: categoriaConfiavel(cls) ? cls.categoria : 'geral',
    classificacao: cls,
    confiavel: categoriaConfiavel(cls),
    curado: false,
  };
}

export function regraDoNicho(nicho) {
  return { ..._cfg.regras.padrao, ...(_cfg.regras.porNicho?.[nicho] || {}) };
}

// ── LEITURA DE PRECO POR LOJA ────────────────────────────────────────────────
// Leitura BARATA de proposito: so preco, sem gerar link de afiliado. O link (e
// o rastreio) so e gerado no disparo, para nao queimar cota de API criando
// shortlink de produto que nao vai sair.
async function lerPreco(item, { motivoPagina = 'monitor' } = {}) {
  if (item.loja === 'Shopee') {
    if (!credenciaisShopeeOk()) throw new Error('Shopee nao configurada');
    const node = await buscarProdutoShopee({ shopId: item.shopId, itemId: item.itemId });
    if (!node) {
      const e = new Error('fora do catalogo de afiliados da Shopee (produto retirado ou sem oferta)');
      e.semOfertaLoja = true;
      throw e;
    }
    const p = normalizarShopee(node);
    return { preco: p.preco, precoDe: p.precoDe, disponivel: p.disponivel, titulo: p.titulo };
  }
  if (item.loja === 'Mercado Livre') {
    // API oficial PRIMEIRO. Monitorar e acompanhar o preco de tabela do
    // catalogo: 1 chamada por item, canal oficial, sem antibot e sem cookie.
    // Foi a varredura horaria pela pagina (72 paginas/hora, ~1.700/dia) que
    // atraiu o bloqueio de 25/08. A pagina fica para o que a API nao cobre
    // (anuncio classico, /up/MLBU) e para a divulgacao, que precisa do preco
    // em destaque e dos cupons do anuncio (montarOfertasMlVitrine).
    // Efeito colateral assumido: a pagina trazia o preco em destaque (com o
    // desconto Pix/saldo MP), a API traz o de tabela — a serie sobe uma vez
    // ~3-5% em quem tem esse desconto e segue consistente dali em diante.
    let viaApi = null;
    try { viaApi = await precoCatalogoApiMl(item.asin); }
    catch (e) {
      // Catalogo so com oferta suspeita: nao ha preco confiavel, e a pagina
      // mostraria o mesmo anuncio — falha deste item, com o laudo.
      if (e?.ofertaSuspeita) throw e;
      if (!e?.bloqueioItems) console.warn('[MONITOR] API oficial ML falhou para ' + item.asin + ': ' + e.message + ' — tentando a pagina');
    }
    if (viaApi) return { preco: viaApi.preco, precoDe: viaApi.precoDe, disponivel: true, titulo: null, fonte: 'api',
                         itemId: viaApi.itemId || null,
                         ofertaSuspeita: viaApi.ofertaSuspeita || null };
    // Catalogo existe e ninguem vende = sem oferta (24/10/2026). Antes caia no
    // card do perfil social, que devolvia preco antigo de produto indisponivel.
    const _cat = idCatalogoMl(item.asin, item.url);
    if (_cat && await catalogoSemOfertaMl(_cat)) return { preco: null, precoDe: null, disponivel: false, titulo: null, fonte: 'api' };
    if (!tokenAffOk()) throw new Error('Mercado Livre nao configurado (ML_AFF_TOKEN) e sem cobertura da API oficial para este item');
    // Pagina pela extensao com a cota da finalidade (monitor: teto proprio).
    const d = await buscarDadosProdutoMl(item.url || ('https://www.mercadolivre.com.br/p/' + item.asin), { id: item.asin, motivoPagina });
    return { preco: d.preco, precoDe: d.precoDe, disponivel: d.disponivel !== false, titulo: d.titulo };
  }
  if (ehItemAmazon(item)) {
    // Caminho de UM item: usado so pela releitura avulsa. A varredura passa por
    // lerPrecosAmazon, que agrupa de 10 em 10.
    const p = (await lerPrecosAmazon([item])).get(item.asin);
    if (!p) throw new Error('ASIN nao retornado pela API da Amazon');
    return p;
  }
  throw new Error('loja sem leitura de preco: ' + item.loja);
}

/**
 * Leitura avulsa para quem esta fora da vitrine (avisos de preco dos clientes,
 * avisos-preco.js). Mesmo caminho da varredura, sem tocar a serie do monitor:
 * quem chama decide o que fazer com o preco.
 */
export async function lerPrecoProduto(item, opts = {}) { return lerPreco(item, { motivoPagina: opts.motivoPagina || 'avisos' }); }
export async function lerPrecosAmazonEmLote(itens) { return lerPrecosAmazon(itens); }

/**
 * Leitura em LOTE da Amazon: getItems aceita 10 ASINs por chamada, entao ler um
 * a um seria gastar 10x a cota para o mesmo resultado. Devolve um Map
 * asin -> leitura; ASIN ausente do Map e ASIN que a API nao devolveu (fora do
 * catalogo, retirado do ar ou sem oferta ativa) — quem chama trata como falha
 * daquele item, nunca do lote inteiro.
 */
async function lerPrecosAmazon(itens) {
  const out = new Map();
  if (!itens.length) return out;
  if (!credenciaisAmazonOk()) throw new Error('Amazon nao configurada (AMZ_CLIENT_ID / AMZ_CLIENT_SECRET)');

  const brutos = await buscarProdutosAmazon(itens.map(i => i.asin));
  for (const bruto of brutos) {
    const p = normalizarAmazon(bruto);
    if (!p?.asin) continue;
    out.set(p.asin, { preco: p.preco, precoDe: p.precoDe, disponivel: p.disponivel, titulo: p.titulo });
  }
  return out;
}

// ── DESEMPENHO REAL ──────────────────────────────────────────────────────────
// O ledger e por ASIN da Amazon: e a unica das tres lojas que entrega ganho por
// clique por produto. Shopee e ML devolvem null e seguem sem bonus nem veto —
// ausencia de dado nunca vira penalidade.
/** Este id e um link de cupom (isca)? Ver CFG_PADRAO.desempenho.iscas. */
export function ehIsca(asin) {
  return _cfg.desempenho.iscas.includes(String(asin || '').trim());
}

export function epcDe(asin) {
  const p = _epc?.produtos?.[asin];
  if (!p || !p.cliques) return null;
  return { epc: p.epc ?? 0, cliques: p.cliques, pedidos: p.pedidos ?? 0,
           comissao: p.comissao ?? 0, conversao: p.conversao ?? null,
           ticket: p.ticket ?? 0, nome: p.nome || '', categoria: p.categoria || '' };
}

// Sinais de preco para a NOTA DA OFERTA (nota-oferta.js). So leitura: serie,
// mediana de 30 dias, recorde estrito (mesma regra do selo) e EPC do ledger.
export function sinaisParaNota(asin, preco) {
  const p = Number(preco);
  const st = asin ? estatisticas(asin) : null;
  const d = asin ? epcDe(asin) : null;
  return {
    dias: st?.dias ?? 0,
    mediana30: st?.mediana30 ?? null,
    min90: st?.min90 ?? null,
    recorde: !!(st && Number.isFinite(p) && p > 0 && ehRecordeEstrito(st.serie90, p)),
    epc: d ? d.epc : null,
    cliquesEpc: d ? d.cliques : 0,
  };
}

/** Estado do ledger para o painel (e para saber se o coletor ja rodou). */
export function estadoEpc() {
  const prods = Object.values(_epc?.produtos || {}).filter(p => p.cliques > 0);
  return {
    disponivel: prods.length > 0,
    atualizadoEm: _epc?.atualizadoEm || null,
    janelaDias: _epc?.janelaDias || null,
    produtos: prods.length,
    totais: _epc?.totais || null,
  };
}

// ── AVALIACAO ────────────────────────────────────────────────────────────────
/**
 * Decide se o preco lido merece virar oferta. Devolve sempre um objeto com
 * `passou` e `motivo` — o motivo alimenta o modo sombra, que e onde o operador
 * calibra as regras antes de ligar o envio.
 */
// Cupom que o OPERADOR vinculou ao produto (campo cupom da vitrine). Regra da
// operacao: o monitor nunca escolhe cupom da base sozinho — so usa o que foi
// informado para aquele produto.
//
// Cupom SEM CODIGO na Amazon (16/12/2026): vinculo que e frase ("15% DE
// DESCONTO NO CARRINHO"), nao codigo, so entra com a PAGINA do produto
// confirmando a promocao ha pouco (CUPOM_PAGINA_VALIDADE_MS). O Whisky Bell's
// (B07FPYWGSR) saiu com "CUPOM 15% DE DESCONTO NO CARRINHO", vinculo de
// setembro valido ate 31/12, e a pagina ja nao tinha a promocao: preco, De/Por
// e selo calculados sobre um preco que nao existia no carrinho. Sem confirmacao
// (pagina sem a promocao, pagina indisponivel ou nunca conferida) a oferta e
// avaliada e publicada so pelo preco de etiqueta.
const CUPOM_PAGINA_VALIDADE_MS = 30 * 60000;
const _cupomPaginaConf = new Map();   // asin -> { em, ok, motivo, cod }

function cupomSemCodigo(cod) { return /[\s%]/.test(String(cod || '').trim()); }

// O cupom vinculado ao item precisa da confirmacao da pagina?
function cupomExigePagina(item) {
  const cod = String(item?.cupom || '').trim();
  return !!cod && ehItemAmazon(item) && cupomSemCodigo(cod);
}

/**
 * O cupom vinculado ao item pode ser aplicado agora? true para cupom com codigo
 * e para outras lojas (regra antiga); cupom sem codigo da Amazon so com a
 * confirmacao da pagina valida (confirmarCupomVinculadoNaPagina).
 */
export function cupomVinculadoLiberado(item) {
  if (!cupomExigePagina(item)) return true;
  const cod = String(item.cupom).trim();
  const c = _cupomPaginaConf.get(String(item.asin || ''));
  return !!(c && c.ok === true && c.cod === cod && (Date.now() - c.em) < CUPOM_PAGINA_VALIDADE_MS);
}

/**
 * Confere na pagina do produto o cupom sem codigo vinculado a um item da
 * Amazon. Nao faz nada (nem le pagina) para outras lojas, item sem cupom,
 * cupom com codigo ou cupom fora da base/vencido. Nunca lanca.
 */
export async function confirmarCupomVinculadoNaPagina(item) {
  try {
    if (!cupomExigePagina(item)) return;
    const cod = String(item.cupom).trim();
    const reg = cupomPorCodigo(item.loja, cod);
    if (!reg || !cupomVigente(reg)) return;
    const asin = String(item.asin);
    let ok = false, motivo = 'pagina indisponivel';
    try {
      const r = await lerCuponsPaginaAmazon(asin);
      if (r?.ok) {
        const emReais = reg.tipo === 'reais';
        ok = (r.cupons || []).some(x => x && !x.primeiraCompra && !x.prime && !x.pagamento
          && (emReais ? x.tipo === 'valor' : x.tipo === 'pct')
          && Number(x.valor) === Number(reg.valor));
        motivo = ok ? null : 'pagina sem a promocao';
      }
    } catch (e) { ok = false; motivo = 'pagina indisponivel'; }
    const ant = _cupomPaginaConf.get(asin);
    _cupomPaginaConf.set(asin, { em: Date.now(), ok, motivo, cod });
    if (_cupomPaginaConf.size > 500) _cupomPaginaConf.delete(_cupomPaginaConf.keys().next().value);
    const mudou = !ant || ant.ok !== ok || ant.cod !== cod;
    if (mudou && !ok) console.log('[PRECOS] Cupom vinculado ' + cod + ' de ' + asin + ' NAO confirmado na pagina (' + motivo + ') — segue sem cupom.');
    else if (mudou && ok) console.log('[PRECOS] Cupom vinculado ' + cod + ' de ' + asin + ' confirmado na pagina.');
  } catch (e) { /* conferencia nunca segura a varredura nem o disparo */ }
}

function cupomVinculado(item, preco) {
  const cod = String(item?.cupom || '').trim();
  if (!cod || !Number.isFinite(preco) || preco <= 0) return null;
  const reg = cupomPorCodigo(item.loja, cod);
  if (!reg || !cupomVigente(reg)) return null;
  if (!cupomVinculadoLiberado(item)) return null;
  const desconto = calcularDesconto(reg, preco);
  return desconto > 0 ? { reg, desconto } : null;
}

function _normTexto(s) { return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase(); }
function motivoEvitado(item) {
  const c = _cfg.curadoria || {};
  const asin = String(item?.asin || '');
  const p = (c.produtosEvitados || []).find(x => x.asin === asin);
  if (p) return 'produto (' + (p.motivo || 'recusado') + ')';
  const lj = (c.lojasEvitadas || []).find(x => _normTexto(x.loja) === _normTexto(item?.loja));
  if (lj) return 'loja ' + lj.loja + ' (' + (lj.motivo || 'recusada') + ')';
  const nome = _normTexto(item?.nome);
  const t = (c.termosEvitados || []).find(x => nome.includes(_normTexto(x.termo)));
  if (t) return 'termo "' + t.termo + '" (' + (t.motivo || 'recusado') + ')';
  return null;
}
/**
 * Recusa um candidato COM motivo; o motivo pode virar regra:
 *   aprender: 'produto' | 'termo' | 'loja' | null   (termo exige `termo`)
 */
export function recusarCandidato(asin, { motivo = '', aprender = null, termo = '' } = {}) {
  const f = _estado.fila.find(x => x.asin === asin) || null;
  const item = itemVitrine(asin) || f || { asin };
  const em = new Date().toISOString();
  const c = _cfg.curadoria;
  let aprendeu = null;
  if (aprender === 'produto') { if (!c.produtosEvitados.some(x => x.asin === asin)) c.produtosEvitados.push({ asin, motivo, em }); aprendeu = 'produto ' + asin; }
  else if (aprender === 'loja' && item.loja) { if (!c.lojasEvitadas.some(x => _normTexto(x.loja) === _normTexto(item.loja))) c.lojasEvitadas.push({ loja: item.loja, motivo, em }); aprendeu = 'loja ' + item.loja; }
  else if (aprender === 'termo' && String(termo).trim().length >= 3) { const tt = String(termo).trim().slice(0, 60); if (!c.termosEvitados.some(x => _normTexto(x.termo) === _normTexto(tt))) c.termosEvitados.push({ termo: tt, motivo, em }); aprendeu = 'termo "' + tt + '"'; }
  c.recusas.unshift({ asin, nome: String(item.nome || f?.nome || '').slice(0, 120), loja: item.loja || null, motivo: String(motivo).slice(0, 200), aprendeu, em });
  c.recusas = c.recusas.slice(0, 300);
  removerDaFila(asin);
  if (aprendeu) {
    // Regra nova derruba tambem o que ja estava na fila e bate nela.
    _estado.fila = _estado.fila.filter(x => !motivoEvitado(itemVitrine(x.asin) || x));
  }
  gravar(ARQ_CFG, _cfg);
  gravar(ARQ_ESTADO, _estado);
  return { ok: true, asin, aprendeu, naFila: _estado.fila.length };
}
export function curadoriaEstado() {
  const c = _cfg.curadoria;
  return { termosEvitados: c.termosEvitados, produtosEvitados: c.produtosEvitados, lojasEvitadas: c.lojasEvitadas, recusas: c.recusas.slice(0, 100) };
}
export function curadoriaRemover({ tipo, valor }) {
  const c = _cfg.curadoria; let n = 0;
  if (tipo === 'termo')   { const a = c.termosEvitados.length;   c.termosEvitados   = c.termosEvitados.filter(x => _normTexto(x.termo) !== _normTexto(valor)); n = a - c.termosEvitados.length; }
  if (tipo === 'produto') { const a = c.produtosEvitados.length; c.produtosEvitados = c.produtosEvitados.filter(x => x.asin !== valor); n = a - c.produtosEvitados.length; }
  if (tipo === 'loja')    { const a = c.lojasEvitadas.length;    c.lojasEvitadas    = c.lojasEvitadas.filter(x => _normTexto(x.loja) !== _normTexto(valor)); n = a - c.lojasEvitadas.length; }
  if (n) gravar(ARQ_CFG, _cfg);
  return { ok: true, removidos: n };
}

export function avaliar(item, leitura, stats, nicho, curado = false) {
  const r = regraDoNicho(nicho);
  const preco = leitura.preco;
  // 'curado' viaja com o candidato ate o publicador: e ele que decide se a
  // oferta escapa da cota e do espacamento longo.
  const base = { asin: item.asin, nome: item.nome, loja: item.loja, nicho, preco,
                 curado: !!curado, grupo: String(item.grupo || '').trim() || null };

  if (!Number.isFinite(preco) || preco <= 0)  return { ...base, passou: false, motivo: 'sem preco' };
  if (r.exigirDisponivel && leitura.disponivel === false)
                                              return { ...base, passou: false, motivo: 'indisponivel' };
  const ev = motivoEvitado(item);
  if (ev)                                     return { ...base, passou: false, motivo: 'evitado: ' + ev };
  if (!stats)                                 return { ...base, passou: false, motivo: 'sem serie' };
  if (stats.dias < r.maturidadeMinDias)
    return { ...base, passou: false, motivo: 'serie imatura (' + stats.dias + '/' + r.maturidadeMinDias + ' dias)' };
  if (preco < r.precoMin)                     return { ...base, passou: false, motivo: 'abaixo do preco minimo' };
  if (preco > r.precoMax)                     return { ...base, passou: false, motivo: 'acima do preco maximo' };

  // Num grupo, so a loja mais barata AGORA pode disparar. Anunciar a Amazon a
  // R$ 240 tendo o ML a R$ 210 na mesma base seria indefensavel.
  if (!ehMelhorDoGrupo(item, preco))
    return { ...base, passou: false, motivo: 'outra loja do mesmo produto esta mais barata' };

  const ref = stats.mediana30 ?? stats.min90;
  if (!Number.isFinite(ref) || ref <= 0)      return { ...base, passou: false, motivo: 'sem referencia' };

  // ── DUAS LEITURAS DA MESMA QUEDA ──
  // BRUTO    preco de etiqueta contra o historico de etiqueta.
  // EFETIVO  preco depois do melhor cupom vigente, contra o historico de preco
  //          efetivo. Existe porque cupom novo derruba o que o cliente paga sem
  //          mexer na etiqueta: sem esta serie, 20% de cupom num produto de
  //          preco parado e invisivel para o monitor. E o contrario tambem —
  //          produto que TINHA cupom e nao tem mais ficou mais caro, e so a
  //          serie efetiva registra isso.
  // 'noPatamar' e o portao exigirMinimo90d (com tolerancia: empatar com o
  // minimo conta). 'recorde' e o SELO — "menor preco em 90 dias" no card e o
  // bonus de score — e so vale abaixo do minimo anterior ao patamar atual.
  const medir = (p, refer, minimo, serie) => {
    if (!Number.isFinite(p) || p <= 0 || !Number.isFinite(refer) || refer <= 0) return null;
    const lim = Number.isFinite(minimo) ? minimo * (1 + (r.toleranciaMinimoPct || 0) / 100) : null;
    return {
      quedaPct: Math.round((1 - p / refer) * 1000) / 10,
      quedaRs:  Math.round((refer - p) * 100) / 100,
      noPatamar: lim === null ? false : p <= lim,
      recorde:  ehRecordeEstrito(serie, p),
      // Piso em reais proporcional (06/12/2026, aprovado pelo Davi): o menor
      // entre quedaMinReais e quedaMinReaisPct% do preco de referencia.
      pisoRs: Number(r.quedaMinReaisPct) > 0
        ? Math.min(r.quedaMinReais, Math.round(refer * r.quedaMinReaisPct) / 100)
        : r.quedaMinReais,
    };
  };
  const aprova = (m) => m
    && m.quedaPct >= r.quedaMinPct
    && m.quedaRs  >= m.pisoRs
    && (!r.exigirMinimo90d || m.noPatamar);

  const mBruto = medir(preco, ref, stats.min90, stats.serie90);

  // A leitura efetiva so entra quando a serie efetiva ja existe E o cupom de
  // agora e real: o desconto e recalculado aqui, nao herdado do que estava
  // gravado ontem.
  // Cupom INFORMADO com a oferta (post, pagina da loja, lista: leitura.
  // precoComCupom) vence o vinculado — e o preco que o cliente vai pagar.
  let cupomAtual = null;
  const pcc = Number(leitura.precoComCupom);
  if (Number.isFinite(pcc) && pcc > 0 && pcc < preco) {
    cupomAtual = { reg: { codigo: leitura.cupomCodigo || null }, desconto: Math.round((preco - pcc) * 100) / 100, informado: true };
  } else if (_cfg.publicacao.aplicarCupom) {
    try { cupomAtual = cupomVinculado(item, preco); } catch (e) { cupomAtual = null; }
  }
  const precoEfetivo = cupomAtual ? Math.round((preco - cupomAtual.desconto) * 100) / 100 : preco;
  const ef = stats.efetivo;
  const efMaduro = !!(ef && ef.dias >= r.maturidadeMinDias);
  // Serie com cupom madura: compara contra ela (cupom que existe sempre nao e
  // queda). Sem ela, o preco com cupom e comparado com a serie de etiqueta
  // (nossa + Keepa) — sem isto o cupom era ignorado e a oferta descartada.
  const usarEfetivo = (_cfg.publicacao.considerarCupom || cupomAtual?.informado) && (efMaduro || !!cupomAtual);
  const mEfet = !usarEfetivo ? null
    : efMaduro ? medir(precoEfetivo, ef.mediana30 ?? ef.min90, ef.min90, stats.serieEf90)
    : medir(precoEfetivo, ref, stats.min90, stats.serie90);

  // Vence a leitura que APROVA. Se as duas aprovam, vence a de queda maior — e
  // ela que descreve melhor o tamanho real da oportunidade.
  // Queda grande com cupom (>= cupomSemPatamarPct) nao precisa ser o menor
  // preco de 90 dias (21/11/2026): o cupom de hoje e a oportunidade.
  const cupomSemPatamar = Number(_cfg.publicacao.cupomSemPatamarPct ?? 20);
  const aprovaE = (m) => aprova(m) || (!!m && !!cupomAtual && cupomSemPatamar > 0
    && m.quedaPct >= Math.max(cupomSemPatamar, r.quedaMinPct) && m.quedaRs >= m.pisoRs);
  const okB = aprova(mBruto), okE = aprovaE(mEfet);
  let venc = null, via = null;
  if (okB && okE) { const b = mBruto.quedaPct >= mEfet.quedaPct; venc = b ? mBruto : mEfet; via = b ? 'preco' : 'cupom'; }
  else if (okB)   { venc = mBruto; via = 'preco'; }
  else if (okE)   { venc = mEfet;  via = 'cupom'; }

  const melhorParaRelato = venc || mBruto || { quedaPct: 0, quedaRs: 0, recorde: false };
  const detalhe = { ...base, mediana30: stats.mediana30, min90: stats.min90,
                    quedaPct: melhorParaRelato.quedaPct, quedaRs: melhorParaRelato.quedaRs,
                    recorde: melhorParaRelato.recorde, diasSerie: stats.dias,
                    via, precoEfetivo,
                    quedaPctBruto: mBruto?.quedaPct ?? null,
                    quedaPctEfetivo: mEfet?.quedaPct ?? null,
                    medianaEfetiva30: ef?.mediana30 ?? null,
                    refCupom: mEfet ? (efMaduro ? 'serie com cupom' : 'serie de etiqueta') : null,
                    minEfetivo90: ef?.min90 ?? null };

  if (!venc) {
    // O motivo relata a leitura BRUTA (a que sempre existe); quando a efetiva
    // chegou perto, o operador ve os dois numeros no modo sombra.
    // Relata a leitura que chegou mais perto (com cupom, se for ela).
    const usaE = mEfet && (!mBruto || mEfet.quedaPct > mBruto.quedaPct);
    const m = usaE ? mEfet : mBruto;
    if (!m) return { ...detalhe, passou: false, motivo: 'sem referencia' };
    if (usaE && m.quedaPct >= r.quedaMinPct && m.quedaRs >= m.pisoRs)
      return { ...detalhe, passou: false, motivo: 'com cupom: queda de ' + m.quedaPct + '%, mas nao esta no menor patamar de 90 dias'
        + (cupomSemPatamar > 0 ? ' (sem patamar so a partir de ' + cupomSemPatamar + '%)' : '') };
    if (m.quedaPct < r.quedaMinPct)
      return { ...detalhe, passou: false, motivo: 'queda de ' + m.quedaPct + '% < ' + r.quedaMinPct + '%'
        + (mEfet ? ' (com cupom: ' + mEfet.quedaPct + '%)' : '') };
    if (m.quedaRs < m.pisoRs)
      return { ...detalhe, passou: false, motivo: 'queda de R$ ' + m.quedaRs.toFixed(2) + ' < R$ ' + m.pisoRs.toFixed(2) };
    return { ...detalhe, passou: false, motivo: 'nao esta no menor patamar de 90 dias' };
  }
  const quedaPct = venc.quedaPct, quedaRs = venc.quedaRs, recorde = venc.recorde;

  // Cooldown por PRODUTO, nao por item: se a mesma furadeira esta cadastrada em
  // tres lojas, ela nao pode sair segunda pela Amazon, quarta pela Shopee e
  // sexta pelo ML. Quem recebe e o mesmo grupo de WhatsApp, e para ele e a
  // mesma oferta repetida.
  const grupoItem = String(item.grupo || '').trim();
  const ultimo = grupoItem
    ? itensDoGrupo(grupoItem).reduce((max, i) =>
        Math.max(max, i.ultimoDisparo ? Date.parse(i.ultimoDisparo) : 0), 0)
    : (item.ultimoDisparo ? Date.parse(item.ultimoDisparo) : 0);
  const diasDesde = ultimo ? (Date.now() - ultimo) / 86400000 : 999;
  if (diasDesde < r.reenvioMinDias)
    return { ...detalhe, passou: false, motivo: 'enviado ha ' + Math.floor(diasDesde) + 'd (minimo ' + r.reenvioMinDias + 'd)' };

  // MESMO PRECO JA ENVIADO (out/2026). O cooldown acima so enxerga disparo do
  // proprio monitor (ultimoDisparo da vitrine). Oferta que saiu pelo radar de
  // grupo ou aprovada a mao fica no historico de envios e nao contava: a escada
  // Mor saiu a R$ 489,99 em 24/09 pelo radar e o monitor quis manda-la de novo a
  // R$ 489,99 em 04/10 como "queda". Regra: enviado nos ultimos
  // 'reenvioMesmoPrecoDias' a preco igual ou menor (tolerancia de 1%) -> segura.
  // So libera se o preco de agora estiver de fato abaixo do que ja mandamos.
  if (r.reenvioMesmoPrecoDias > 0 && typeof _deps?.enviosRecentes === 'function') {
    let envios = [];
    try { envios = _deps.enviosRecentes(item.asin, r.reenvioMesmoPrecoDias) || []; } catch { envios = []; }
    const pAgora = Math.min(preco, Number.isFinite(precoEfetivo) ? precoEfetivo : preco);
    const repetido = envios
      .filter(e => Number.isFinite(e?.preco) && e.preco > 0 && pAgora >= e.preco * 0.99)
      .sort((a, b) => a.preco - b.preco)[0];
    if (repetido) {
      const dd = Math.max(0, Math.floor((Date.now() - Date.parse(repetido.em)) / 86400000));
      return { ...detalhe, passou: false,
               motivo: 'enviado ha ' + dd + 'd a R$ ' + repetido.preco.toFixed(2).replace('.', ',')
                 + ' (mesmo preco ou menor; janela ' + r.reenvioMesmoPrecoDias + 'd)' };
    }
  }

  // Veto por desempenho: produto com amostra suficiente que so consome clique
  // nao sai, por mais fundo que esteja o desconto. Sem dado no ledger nao ha
  // veto — ausencia de informacao nao pode virar condenacao.
  //
  // Isca nunca e vetada: o EPC dela e zero porque a comissao que ela gera esta
  // registrada em OUTRO produto, nao porque ela nao rende.
  const d = epcDe(item.asin);
  const sc = _cfg.desempenho.score;
  if (!ehIsca(item.asin) && d && d.cliques >= sc.cliquesParaVeto && d.epc < sc.epcVeto) {
    return { ...detalhe, passou: false, epc: d.epc, cliquesEpc: d.cliques,
             motivo: 'EPC de R$ ' + d.epc.toFixed(2) + ' em ' + d.cliques + ' cliques (minimo R$ '
               + sc.epcVeto.toFixed(2) + ')' };
  }

  // Score: a queda e o corpo da nota; recorde, cupom e desempenho sao bonus. O
  // que ordena a fila continua sendo a profundidade real do desconto — o EPC
  // desempata entre dois descontos parecidos, e e assim que produto que paga
  // bem passa na frente de produto que so tem numero bonito.
  let score = quedaPct;
  if (recorde) score += 10;
  // Reaproveita o cupom ja calculado na leitura efetiva — chamar de novo aqui
  // era uma segunda varredura da base de cupons para o mesmo resultado.
  if (cupomAtual) score += 5;
  if (d) score += d.epc * sc.pesoEpc;

  return { ...detalhe, passou: true, motivo: 'ok', score: Math.round(score * 10) / 10,
           // cupomVinculado devolve { reg, desconto } — ler .codigo direto
           // do retorno deixava este campo sempre nulo, e a fila do painel
           // aparecia sem cupom mesmo quando havia um aplicavel.
           cupom: cupomAtual?.reg?.codigo || null,
           descontoCupom: cupomAtual?.desconto || null,
           epc: d?.epc ?? null, cliquesEpc: d?.cliques ?? null };
}

// ── SEMEADURA DA VITRINE PELO DESEMPENHO ─────────────────────────────────────
/**
 * Cadastra na vitrine, sozinho, o ASIN que ja provou que converte.
 *
 * A curadoria manual tem um teto obvio: ninguem cola 150 links por semana. E o
 * ledger sabe de coisa que a curadoria nao sabe — conversao acima de 100%
 * significa que a pessoa entrou por um link nosso e comprou AQUILO sem que
 * aquilo tivesse sido divulgado. Esse produto nunca apareceria numa lista feita
 * a mao, porque ninguem sabia que ele existia na cabeca do publico.
 *
 * Só cadastra: o produto entra na vitrine e passa a ser vigiado como qualquer
 * outro, sujeito a mesma regra de disparo. Semear nao e publicar.
 */
export function semearVitrinePorDesempenho({ simular: apenasSimular = false } = {}) {
  const cfg = _cfg.desempenho.semear;
  const prods = Object.values(_epc?.produtos || {});
  const saida = { candidatos: 0, cadastrados: [], ignorados: {}, jaNaVitrine: 0, tetoAtingido: false };

  if (!prods.length) { saida.erro = 'ledger de EPC vazio — o coletor ainda nao rodou'; return saida; }

  const naVitrine = new Set(listarVitrine().map(i => String(i.asin)));
  // Teto conta so o que ESTE mecanismo cadastrou: produto colado a mao nao
  // pode consumir a cota do automatico, nem o contrario.
  const jaSemeados = listarVitrine().filter(i => i.origemSemeadura === 'epc').length;
  let vagas = Math.max(0, cfg.maximo - jaSemeados);

  const elegiveis = prods
    .filter(p => {
      if (!/^B[A-Z0-9]{9}$/.test(String(p.asin || ''))) return false;
      if (naVitrine.has(p.asin)) { saida.jaNaVitrine++; return false; }
      // Isca fica de fora nos dois sentidos: o EPC alto ou baixo dela nao diz
      // nada sobre o produto em si, e ela nao existe para ser divulgada.
      if (ehIsca(p.asin)) {
        saida.ignorados['isca de cupom'] = (saida.ignorados['isca de cupom'] || 0) + 1;
        return false;
      }
      saida.candidatos++;
      if (p.cliques < cfg.cliquesMin) {
        saida.ignorados['amostra pequena (< ' + cfg.cliquesMin + ' cliques)'] =
          (saida.ignorados['amostra pequena (< ' + cfg.cliquesMin + ' cliques)'] || 0) + 1;
        return false;
      }
      if ((p.epc || 0) < cfg.epcMin) {
        saida.ignorados['EPC abaixo de R$ ' + cfg.epcMin.toFixed(2)] =
          (saida.ignorados['EPC abaixo de R$ ' + cfg.epcMin.toFixed(2)] || 0) + 1;
        return false;
      }
      if (!p.nome) {
        saida.ignorados['sem titulo no ledger'] = (saida.ignorados['sem titulo no ledger'] || 0) + 1;
        return false;
      }
      return true;
    })
    // Ordem por comissao total, nao por EPC: entre dois produtos que passam no
    // corte, entra primeiro o que move mais dinheiro de verdade.
    .sort((a, b) => (b.comissao || 0) - (a.comissao || 0));

  for (const p of elegiveis) {
    if (vagas <= 0) { saida.tetoAtingido = true; break; }
    if (saida.cadastrados.length >= cfg.porRodada) break;
    if (!apenasSimular) {
      salvarItemVitrine({
        asin: p.asin, loja: 'Amazon', nome: p.nome,
        url: 'https://www.amazon.com.br/dp/' + p.asin,
        origemSemeadura: 'epc',
      });
    }
    saida.cadastrados.push({ asin: p.asin, nome: p.nome, epc: p.epc, cliques: p.cliques,
                             comissao: p.comissao, conversao: p.conversao });
    vagas--;
  }

  if (!apenasSimular && saida.cadastrados.length) {
    console.log('[PRECOS] Semeadura por desempenho — ' + saida.cadastrados.length
      + ' produto(s) cadastrado(s) na vitrine (EPC >= R$ ' + cfg.epcMin + ').');
  }
  return saida;
}

// ── VIGILANCIA AUTOMATICA (entrada, expurgo, camadas) ───────────────────────
/**
 * Coloca sob vigilancia de preco um produto que acabou de ser DIVULGADO.
 *
 * Chamado pelo server no momento do disparo. O criterio e divulgacao e nao
 * captura de propósito: captura sao ~100 produtos/dia e a lista estouraria em
 * semanas; divulgado sao ~20 distintos/dia, e e sobre esses que a pergunta
 * "este preco esta bom?" vai ser feita de novo no futuro.
 *
 * Idempotente: produto ja cadastrado (a mao, por EPC ou por divulgacao) so tem
 * a data de ultima divulgacao renovada — o cadastro manual nunca e sobrescrito
 * nem tem a origem trocada.
 */
// ── SOMBRA: A REGRA JULGA CADA DISPARO REAL ─────────────────────────────────
// Toda oferta que sai (fila, auto-envio, lista, monitor) passa por aqui ANTES
// de semear a serie, e a regra do nicho da o seu veredito com o que sabia
// naquele instante: passou / sem serie / serie imatura / sem queda / so com
// cupom / outra loja mais barata. Nada e bloqueado — e um espelho para
// calibrar a regra contra o olho do operador. Quando o produto ja estava na
// fila do monitor, registra quantos minutos antes ele tinha sido sinalizado.
const VEREDITOS_MAX = 800;   // ~1 semana de disparos: base do corte medido pelo filtro
function classeDoVeredito(av) {
  if (av.passou) return 'passou';
  const mo = String(av.motivo || '');
  if (mo.startsWith('sem serie')) return 'sem serie';
  if (mo.startsWith('serie imatura')) return 'serie curta';
  if (mo.startsWith('sem preco') || mo.startsWith('sem referencia')) return 'sem preco';
  if (mo.startsWith('outra loja')) return 'outra loja mais barata';
  if (mo.includes('cupom')) return 'so com cupom';
  if (mo.startsWith('abaixo') || mo.startsWith('acima')) return 'fora da faixa de preco';
  return 'sem queda';
}
// ── TRES LINHAS DE PRECO (20/11/2026) ──────────────────────────────────────
// Ver CFG_PADRAO.linhas. Hoje fica FORA da conta: so o dia anterior conta como
// historia. Dia com captura entra no patamar de promocao; a leitura daquele
// dia (diasL), se houve, entra no cheio. Dia sem captura: Keepa primeiro (nao
// tem o vies de dia de post), depois a nossa leitura.
function linhasDePreco(h) {
  if (!h) return null;
  const cfg = _cfg.linhas || CFG_PADRAO.linhas;
  const hoje = diaSP();
  const corte90 = diaSP(Date.now() - 90 * 86400000);
  const corte30 = diaSP(Date.now() - 30 * 86400000);
  const leit = [], promo = [], todos = [], leit30 = [];
  const dias = new Set([...Object.keys(h.dias || {}), ...Object.keys(h.diasK || {})]);
  for (const d of dias) {
    if (d < corte90 || d >= hoje) continue;
    const nLeit = leit.length;
    const geral = h.dias?.[d] ?? h.diasK?.[d];
    if (Number.isFinite(geral)) todos.push(geral);
    const cap = h.diasC?.[d];
    if (cap !== undefined) {
      promo.push(cap);
      const l = h.diasL?.[d] ?? h.diasK?.[d];
      if (Number.isFinite(l)) leit.push(l);
    } else {
      const l = h.diasK?.[d] ?? h.dias?.[d];
      if (Number.isFinite(l)) leit.push(l);
    }
    if (d >= corte30 && leit.length > nLeit) leit30.push(leit[leit.length - 1]);
  }
  const r2 = v => Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
  const cheio90 = leit.length >= cfg.minCheio ? r2(medianaDe(leit)) : null;
  // Preco cheio = o MENOR entre a mediana de 90 dias, a de 12 meses do Keepa e
  // a tabela da Amazon (ver CFG_PADRAO.linhas.referenciaLonga). baseCheio diz
  // de onde veio, para o card e o relatorio.
  const ref = h.refK;
  const refValida = ref && (Date.now() - Date.parse(ref.em || 0)) <= REF_LONGA_VALIDADE_DIAS * 86400000;
  const cheioLongo = refValida && cfg.referenciaLonga && ref.m365 && ref.n365 >= cfg.minDiasLongo ? ref.m365 : null;
  const tabela = refValida && cfg.tetoTabela && ref.lista ? ref.lista : null;
  let cheio = cheio90, baseCheio = cheio90 ? '90d' : null;
  if (cheioLongo && (!cheio || cheioLongo < cheio)) { cheio = cheioLongo; baseCheio = '12m'; }
  if (tabela && (!cheio || tabela < cheio)) { cheio = tabela; baseCheio = 'tabela'; }
  const cheio30 = cfg.cheioRecente !== 0 && leit30.length >= (cfg.minCheio30 ?? 5) ? medianaDe(leit30) : null;
  if (cheio30 && (!cheio || cheio30 < cheio)) { cheio = cheio30; baseCheio = '30d'; }
  return {
    cheio: r2(cheio),
    cheio30: r2(cheio30),
    nCheio30: leit30.length,
    baseCheio,
    cheio90,
    cheioLongo: r2(cheioLongo),
    tabela: r2(tabela),
    nCheio: leit.length,
    patamarPromo: promo.length >= cfg.minPromo ? r2(medianaDe(promo)) : null,
    nPromo: promo.length,
    minAnterior: todos.length >= cfg.minDiasMinimo ? r2(Math.min(...todos)) : null,
    nDias: todos.length,
  };
}

/**
 * Veredito das tres linhas para um preco. SOMBRA: nada e barrado por isto.
 *   imperdivel  no menor preco de 90 dias, ou abaixo do patamar de promocao
 *   boa         no patamar de promocao (ou queda funda contra o cheio)
 *   comum       entre o patamar de promocao e o preco cheio
 *   falsa       no preco cheio ou acima
 */
export function vereditoLinhas(asin, preco) {
  const p = Number(preco);
  const h = _hist[asin];
  if (!h || !Number.isFinite(p) || p <= 0) return { classe: 'sem base', motivo: 'sem serie' };
  const L = linhasDePreco(h) || {};
  const cfg = _cfg.linhas || CFG_PADRAO.linhas;
  const { cheio, patamarPromo, minAnterior } = L;
  const descontoRealPct = cheio ? Math.round((1 - p / cheio) * 1000) / 10 : null;
  const base = { ...L, preco: p, descontoRealPct };
  if (!cheio && !patamarPromo && !Number.isFinite(minAnterior)) return { ...base, classe: 'sem base', motivo: 'historico curto' };
  // Imperdivel tambem exige distancia do preco cheio (quando ele e conhecido).
  const longeDoCheio = descontoRealPct === null || descontoRealPct >= (cfg.minDescontoImperdivelPct ?? 8);
  if (longeDoCheio && Number.isFinite(minAnterior) && p <= minAnterior * (1 + cfg.tolMinimoPct / 100) && !(descontoRealPct !== null && descontoRealPct <= 0))
    return { ...base, classe: 'imperdivel', motivo: 'no menor preco de 90 dias' };
  if (longeDoCheio && patamarPromo && p <= patamarPromo * (1 - cfg.imperdivelAbaixoPromoPct / 100))
    return { ...base, classe: 'imperdivel', motivo: 'abaixo do patamar de promocao' };
  // Boa tambem exige distancia minima do preco cheio, quando ele e conhecido.
  const longeParaBoa = descontoRealPct === null || descontoRealPct >= (cfg.minDescontoBoaPct ?? 5);
  if (longeParaBoa && patamarPromo && p <= patamarPromo * (1 + cfg.promoFolgaPct / 100))
    return { ...base, classe: 'boa', motivo: 'no patamar de promocao' };
  if (cheio && p >= cheio * (1 - cfg.falsoAteCheioPct / 100))
    return { ...base, classe: 'falsa', motivo: 'no preco cheio ou acima' };
  if (cheio && !patamarPromo)
    return descontoRealPct >= cfg.quedaBoaSemPromoPct
      ? { ...base, classe: 'boa', motivo: descontoRealPct + '% abaixo do preco cheio' }
      : { ...base, classe: 'comum', motivo: 'so ' + descontoRealPct + '% abaixo do preco cheio' };
  return { ...base, classe: 'comum', motivo: 'acima do patamar de promocao' };
}

/**
 * Selo da mensagem: { texto, classe } para imperdivel/boa; null no resto.
 * Sem preco cheio conhecido nao ha selo (nao da para dizer "abaixo do normal").
 */
export function seloDasLinhas(asin, preco) {
  const cfg = _cfg.linhas || CFG_PADRAO.linhas;
  if (!cfg.seloAtivo) return null;
  const v = vereditoLinhas(asin, preco);
  if (!v || !v.cheio || !['imperdivel', 'boa'].includes(v.classe)) return null;
  const d = v.descontoRealPct;
  const pct = Number.isFinite(d) && d >= (cfg.seloMinDescontoPct ?? 5) ? Math.floor(d) + '% abaixo do preço normal' : '';
  const titulo = v.classe === 'imperdivel' ? '🔥 OFERTA IMPERDÍVEL' : '✅ BOA OFERTA';
  // normal/pct (21/11/2026): o "De" da mensagem passa a ser o mesmo preco
  // normal do selo, para "De" e "% abaixo" nunca se contradizerem.
  return { classe: v.classe, texto: pct ? titulo + ' · ' + pct : titulo,
           normal: pct ? v.cheio : null, pct: pct ? Math.floor(d) : null, baseCheio: v.baseCheio || null };
}

// Registro das capturas julgadas pelas linhas (sombra), para medir antes de ligar.
const LINHAS_MAX = 1500;
function registrarLinhaCaptura(reg) {
  const lista = _estado.linhasCapturas || (_estado.linhasCapturas = []);
  const dez = Date.now() - 10 * 60000;
  if (lista.some(x => x.asin === reg.asin && x.preco === reg.preco && Date.parse(x.em) >= dez)) return;
  lista.unshift(reg);
  if (lista.length > LINHAS_MAX) lista.length = LINHAS_MAX;
}

export function linhasCapturasRecentes({ dias = 7 } = {}) {
  const corte = Date.now() - dias * 86400000;
  return (_estado.linhasCapturas || []).filter(x => Date.parse(x.em) >= corte);
}

export function relatorioLinhas({ dias = 7 } = {}) {
  const corte = Date.now() - dias * 86400000;
  const lista = (_estado.linhasCapturas || []).filter(x => Date.parse(x.em) >= corte);
  const porClasse = {}, cruzado = {};
  for (const x of lista) {
    porClasse[x.classe] = (porClasse[x.classe] || 0) + 1;
    const k = x.classe + ' x filtro ' + (x.filtro || 'sem julgamento');
    cruzado[k] = (cruzado[k] || 0) + 1;
  }
  const exemplos = {};
  for (const x of lista) {
    const arr = exemplos[x.classe] || (exemplos[x.classe] = []);
    if (arr.length < 8) arr.push(x);
  }
  const comCheio = lista.filter(x => x.cheio).length;
  return { dias, total: lista.length, porClasse, cruzado,
           cobertura: { comPrecoCheio: comCheio, comPatamarPromo: lista.filter(x => x.patamarPromo).length,
                        pctComCheio: lista.length ? Math.round(1000 * comCheio / lista.length) / 10 : null },
           captura: estadoCaptura(), config: _cfg.linhas, exemplos };
}

// Cupom que veio COM a oferta (post do grupo, pagina da loja, lista): pode
// chegar como codigo (string) ou como o objeto da oferta { codigo, desconto }.
// Junto com o preco final informado, vira a leitura com cupom do avaliar —
// o filtro nunca pode descartar uma oferta cujo preco caiu por causa do
// cupom (21/11/2026, regra do Davi).
function leituraComCupom(preco, precoDe, cupom, precoFinal) {
  const p = Number(preco);
  const leitura = { preco: p, precoDe: Number(precoDe), disponivel: true };
  const cod = cupom && typeof cupom === 'object' ? (cupom.codigo || null) : (cupom ? String(cupom) : null);
  let pf = Number(precoFinal);
  if (!(pf > 0) && cupom && typeof cupom === 'object' && Number(cupom.desconto) > 0) pf = p - Number(cupom.desconto);
  if (Number.isFinite(p) && p > 0 && pf > 0 && pf < p - 0.004) {
    leitura.precoComCupom = Math.round(pf * 100) / 100;
    leitura.cupomCodigo = cod;
  }
  return { leitura, codigo: cod };
}

// ── FILTRO DE DISPARO ───────────────────────────────────────────────────────
// Le o veredito do avaliar() so pelo lado do PRECO. Cooldown, EPC, faixa de
// preco e "outra loja mais barata" nao sao desconto falso e nao vetam aqui.
//   nivel 'falsoDesconto'  melhor leitura (bruta ou com cupom) sem queda nenhuma
//   nivel 'semQuedaReal'   caiu, mas abaixo da regra do nicho / fora do minimo 90d
function classificarFiltro(av, stats, nicho) {
  const r = regraDoNicho(nicho);
  if (!stats || !(stats.dias >= r.maturidadeMinDias)) return { julgavel: false, nivel: null, motivo: 'serie imatura ou inexistente' };
  if (av.via) return { julgavel: true, nivel: null, motivo: 'queda real' };
  const qb = Number.isFinite(av.quedaPctBruto) ? av.quedaPctBruto : null;
  const qe = Number.isFinite(av.quedaPctEfetivo) ? av.quedaPctEfetivo : null;
  if (qb === null && qe === null) return { julgavel: false, nivel: null, motivo: av.motivo || 'sem leitura de preco' };
  const melhor = Math.max(qb ?? -Infinity, qe ?? -Infinity);
  // quedaPct e (1 - preco/mediana): negativo = preco ACIMA da mediana. O log
  // antigo mostrava "(-13.4%)" e foi lido como "13% abaixo" (19/11/2026).
  if (melhor <= 0) {
    const acima = Math.round(-melhor * 10) / 10;
    return { julgavel: true, nivel: 'falsoDesconto', quedaPct: melhor,
             motivo: acima > 0 ? 'preco ' + String(acima).replace('.', ',') + '% ACIMA da mediana de 30d'
                               : 'preco igual a mediana de 30d' };
  }
  return { julgavel: true, nivel: 'semQuedaReal', motivo: av.motivo || ('queda de ' + melhor + '%'), quedaPct: melhor };
}

// Mercado Livre sem historico: teto do desconto de etiqueta (07/12/2026,
// decisao do Davi). Oferta do ML sem serie julgavel com "De" x "Por" de 60%
// ou mais e vetada como falso desconto: sem historico nao ha como provar o
// "De" (Smart TV "De R$ 8.000 por R$ 2.399", riscado do proprio vendedor,
// saiu nos 30 gerais). Com historico nada muda. 0 desliga.
const ML_SEM_HISTORICO_DESC_MAX_PCT = (() => {
  const n = Number(process.env.ML_SEM_HISTORICO_DESC_MAX_PCT ?? 60);
  return Number.isFinite(n) && n >= 0 ? n : 60;
})();

/**
 * Consulta ANTES de um disparo automatico. Nao grava nada.
 * Retorna { modo, vetar, julgavel, nivel, veto, bloqueia, motivo, diasSerie, mediana30 }.
 * Mercado Livre sem serie julgavel e "De" x "Por" >= ML_SEM_HISTORICO_DESC_MAX_PCT
 * (modo ativo) volta vetado com deSemComprovacao:true e descontoEtiquetaPct.
 */
export function filtroDisparo(args = {}) {
  const r = filtroDisparoBase(args);
  // Linhas de preco em SOMBRA: acompanham o retorno e entram no relatorio,
  // sem mudar veto nem bloqueio.
  try {
    if (args.asin && Number(args.preco) > 0) {
      const { leitura } = leituraComCupom(args.preco, args.precoDe, args.cupom, args.precoFinal);
      const pPago = leitura.precoComCupom || Number(args.preco);
      const v = vereditoLinhas(args.asin, pPago);
      r.linhas = v;
      // Linhas na decisao (21/11/2026, aprovado pelo Davi):
      // (1) filtro sem serie para julgar + linhas dizendo "falsa" = veta;
      // (2) Amazon: linhas imperdivel/boa (12 meses, tabela, filtro de vendas)
      //     derrubam o veto da serie de 30 dias. Queda anormal nunca muda.
      const cfgF = _cfg.filtroDisparo || CFG_PADRAO.filtroDisparo;
      const cfgL = _cfg.linhas || {};
      if (cfgF.modo === 'ativo' && !r.quedaAnormal) {
        if (cfgL.vetaFalsaSemSerie !== 0 && !r.julgavel && !r.veto && v.classe === 'falsa') {
          Object.assign(r, { julgavel: true, nivel: 'falsoDesconto', veto: true, bloqueia: true, soNicho: false, porLinhas: true,
            motivo: 'linhas de preco: ' + (v.motivo || 'preco no patamar normal') });
        } else if (cfgL.aprovaAmazon !== 0 && r.veto && args.loja === 'Amazon' && (v.classe === 'imperdivel' || v.classe === 'boa')
                   && quedaContraMediana30Ok(pPago, r.mediana30, cfgL.aprovaAmazonMinQueda30Pct ?? 5)) {
          Object.assign(r, { veto: false, bloqueia: false, soNicho: false, porLinhas: true, vetoOriginal: r.nivel,
            nivel: null, motivo: 'linhas de preco: ' + v.classe + ' (' + (v.motivo || '') + ') — vence o veto da serie de 30 dias' });
        }
      }
      registrarLinhaCaptura({ em: new Date().toISOString(), asin: args.asin, loja: args.loja || null,
        nome: String(args.nome || '').slice(0, 90), preco: pPago, precoEtiqueta: Number(args.preco),
        cupom: leitura.cupomCodigo || null, classe: v.classe, motivo: v.motivo,
        cheio: v.cheio ?? null, patamarPromo: v.patamarPromo ?? null, minAnterior: v.minAnterior ?? null,
        descontoRealPct: v.descontoRealPct ?? null,
        filtro: r.nivel || (r.julgavel ? 'queda real' : null) });
    }
  } catch (e) { /* linhas nunca derrubam o filtro */ }
  // Mercado Livre sem historico com "De" de 60%+ (07/12/2026): desconto de
  // ETIQUETA (preco x precoDe), nao o preco com cupom. Erro do filtro nunca
  // derruba a oferta; este bloco tambem nao.
  try {
    const cfgF = _cfg.filtroDisparo || CFG_PADRAO.filtroDisparo;
    const preco = Number(args.preco);
    const de = Number(args.precoDe);
    if (ML_SEM_HISTORICO_DESC_MAX_PCT > 0 && cfgF.modo === 'ativo' && args.loja === 'Mercado Livre'
        && !r.julgavel && !r.veto && !r.quedaAnormal && !String(r.motivo || '').startsWith('erro')
        && preco > 0 && args.precoDe != null && Number.isFinite(de) && de > preco) {
      const pct = Math.round((1 - preco / de) * 100);
      if (pct >= ML_SEM_HISTORICO_DESC_MAX_PCT) {
        Object.assign(r, { julgavel: true, nivel: 'falsoDesconto', veto: true, bloqueia: true, soNicho: false,
          deSemComprovacao: true, descontoEtiquetaPct: pct,
          motivo: 'Mercado Livre sem historico de preco e "De" de ' + pct + '% (teto ' + ML_SEM_HISTORICO_DESC_MAX_PCT + '%): preco riscado sem comprovacao' });
      }
    }
  } catch (e) { /* teto do "De" nunca derruba o filtro */ }
  return r;
}

// Preco pago pelo menos 'minPct'% abaixo da mediana de 30 dias (sem mediana
// conhecida ou minPct 0 = nao exige).
function quedaContraMediana30Ok(pPago, mediana30, minPct) {
  const m = Number(mediana30), p = Number(pPago), min = Number(minPct);
  if (!(min > 0) || !(m > 0) || !(p > 0)) return true;
  return (1 - p / m) * 100 >= min;
}

function filtroDisparoBase({ asin, loja, nome, preco, precoDe, cupom = null, precoFinal = null }) {
  const cfg = _cfg.filtroDisparo || CFG_PADRAO.filtroDisparo;
  const base = { modo: cfg.modo, vetar: cfg.vetar, julgavel: false, nivel: null, veto: false, bloqueia: false };
  // Trava de queda anormal: independente do modo do filtro (ate 'off'). Bloqueia
  // de verdade — quem chama manda para a revisao manual.
  try {
    const tq = quedaAnormal({ asin, preco });
    if (tq.anormal) {
      return { ...base, julgavel: true, nivel: 'quedaAnormal', veto: true, bloqueia: true, quedaAnormal: true,
               quedaPct: tq.quedaPct, diasSerie: tq.diasSerie, mediana30: tq.mediana30,
               motivo: 'queda anormal de ' + String(tq.quedaPct).replace('.', ',') + '% contra a mediana de 30 dias ('
                 + brl(tq.mediana30) + ' -> ' + brl(Number(preco)) + '); ' + tq.limitePct + '% ou mais so sai com revisao' };
    }
  } catch (e) { /* trava nunca derruba envio por erro */ }
  if (cfg.modo === 'off' || !asin || !Number.isFinite(Number(preco)) || Number(preco) <= 0) return base;
  try {
    const item = { ...(itemVitrine(asin) || { asin, loja, nome: nome || '' }) };
    const { leitura, codigo } = leituraComCupom(preco, precoDe, cupom, precoFinal);
    if (codigo && !item.cupom) item.cupom = codigo;
    const stats = estatisticas(asin);
    const { nicho } = nichoDoProduto(item, nome || _hist[asin]?.n || item.nome, { ignorarSemGeral: true });
    const av = avaliar(item, leitura, stats, nicho);
    const c = classificarFiltro(av, stats, nicho);
    // Rigor do nicho (vetarPorNicho) vale para os grupos do nicho; o geral
    // segue com cfg.vetar. Passou so pelo do nicho -> soNicho (o chamador
    // restringe o envio aos grupos do nicho).
    const vetarNicho = (cfg.vetarPorNicho || {})[nicho] || cfg.vetar;
    const vetoGeral = !!c.nivel && (cfg.vetar === 'semQuedaReal' || c.nivel === 'falsoDesconto');
    const veto = !!c.nivel && (vetarNicho === 'semQuedaReal' || c.nivel === 'falsoDesconto');
    let soNicho = !veto && vetoGeral && vetarNicho !== cfg.vetar;
    // Piso do rigor do nicho: passou so pelo moderado com queda abaixo do piso
    // = preco de sempre, veta igual ao geral.
    const piso = Number((cfg.pisoPorNicho || {})[nicho]);
    if (soNicho && Number.isFinite(piso) && piso > 0 && !(Number(c.quedaPct) >= piso)) {
      return { ...base, ...c, nicho, veto: true, soNicho: false, vetarNicho, bloqueia: cfg.modo === 'ativo',
               motivo: 'queda de ' + String(c.quedaPct).replace('.', ',') + '% abaixo do piso de ' + piso + '% do nicho ' + nicho,
               diasSerie: stats?.dias ?? 0, mediana30: stats?.mediana30 ?? null, min90: stats?.min90 ?? null };
    }
    return { ...base, ...c, nicho, veto, soNicho, vetarNicho, bloqueia: veto && cfg.modo === 'ativo',
             diasSerie: stats?.dias ?? 0, mediana30: stats?.mediana30 ?? null, min90: stats?.min90 ?? null,
             precoComCupom: leitura.precoComCupom ?? null, via: av.via || null,
             quedaPctBruto: av.quedaPctBruto ?? null, quedaPctEfetivo: av.quedaPctEfetivo ?? null };
  } catch (e) {
    // Filtro nunca derruba envio: erro = nao julgavel.
    return { ...base, motivo: 'erro: ' + e.message };
  }
}

export function julgarDisparo({ asin, loja, nome, preco, precoDe, origem = null, cupom = null, precoFinal = null }) {
  if (!asin) return null;
  const { leitura, codigo } = leituraComCupom(preco, precoDe, cupom, precoFinal);
  const item = { ...(itemVitrine(asin) || { asin, loja, nome: nome || '' }) };
  if (codigo && !item.cupom) item.cupom = codigo;
  const h = _hist[asin];
  const stats = estatisticas(asin);
  const { nicho } = nichoDoProduto(item, nome || h?.n || item.nome, { ignorarSemGeral: true });
  let av;
  try { av = avaliar(item, leitura, stats, nicho); }
  catch (e) { av = { passou: false, motivo: 'erro: ' + e.message }; }
  const naFila = _estado.fila.find(f => f.asin === asin);
  const reg = {
    em: new Date().toISOString(), asin, loja, nome: String(nome || item.nome || '').slice(0, 120), nicho, origem,
    preco: Number(preco) || null, precoDe: Number(precoDe) || null,
    precoComCupom: leitura.precoComCupom ?? null, cupom: leitura.cupomCodigo || null,
    mediana30: stats?.mediana30 ?? null, min90: stats?.min90 ?? null, diasSerie: stats?.dias ?? 0,
    quedaPct: av.quedaPct ?? null, recorde: !!av.recorde, via: av.via || null,
    veredito: classeDoVeredito(av), motivo: av.motivo || null,
    sinalizadoAntesMin: naFila?.em ? Math.max(0, Math.round((Date.now() - new Date(naFila.em).getTime()) / 60000)) : null,
  };
  try {
    const c = classificarFiltro(av, stats, nicho);
    reg.filtro = { julgavel: c.julgavel, nivel: c.nivel };
  } catch (e) { /* relatorio nao segura envio */ }
  try {
    const vl = vereditoLinhas(asin, leitura.precoComCupom || Number(preco));
    reg.linhas = { classe: vl.classe, descontoRealPct: vl.descontoRealPct ?? null };
  } catch (e) { /* idem */ }
  _estado.vereditosDisparos = [reg, ...(_estado.vereditosDisparos || [])].slice(0, VEREDITOS_MAX);
  return reg;
}
// Dinheiro na mesa: candidato que passou na regra, esta na fila ha mais de N
// horas e ninguem publicou. Em modo sombra a fila so acumula; em modo ativo a
// cota/janela pode ter segurado. Lista o que esta parado, do maior score para o
// menor, com a ultima leitura para conferir se a oferta ainda esta de pe.
export function dinheiroNaMesa({ horas = 6 } = {}) {
  const corte = Date.now() - horas * 3600000;
  const lista = (_estado.fila || [])
    .filter(f => f.em && new Date(f.em).getTime() <= corte && !candidatoSoMonitora(f))
    .map(f => {
      const h = _hist[f.asin];
      const ult = h?.ult || null;
      const precoAgora = ult?.preco ?? null;
      const aindaVale = ult?.disponivel === false ? false
        : (precoAgora != null && Number.isFinite(f.preco)) ? precoAgora <= f.preco * 1.02 : null;
      return { asin: f.asin, nome: f.nome, loja: f.loja, nicho: f.nicho, preco: f.preco, precoAgora, aindaVale,
        mediana30: f.mediana30 ?? null, min90: f.min90 ?? null, quedaPct: f.quedaPct ?? null, recorde: !!f.recorde,
        score: f.score ?? null, naFilaDesde: f.em, paradoHaH: +((Date.now() - new Date(f.em).getTime()) / 3600000).toFixed(1),
        curado: !!f.curado, naVitrine: !!itemVitrine(f.asin) };
    })
    .sort((a, b) => (b.score || 0) - (a.score || 0));
  return { horas, modo: _cfg.modo, ativo: !!_cfg.ativo, total: lista.length, lista };
}
export function vereditosDisparos({ dias = 7 } = {}) {
  const corte = Date.now() - dias * 86400000;
  const lista = (_estado.vereditosDisparos || []).filter(v => new Date(v.em).getTime() >= corte);
  const porVeredito = {};
  for (const v of lista) porVeredito[v.veredito] = (porVeredito[v.veredito] || 0) + 1;
  const sinalizados = lista.filter(v => v.sinalizadoAntesMin != null);
  // Quanto o filtro de disparo cortaria (ou cortou) do que saiu. So conta
  // registro com o campo — os anteriores a set/2026 ficam fora da conta.
  const comFiltro = lista.filter(v => v.filtro);
  const filtro = {
    ...(_cfg.filtroDisparo || {}),
    registros: comFiltro.length,
    julgaveis: comFiltro.filter(v => v.filtro.julgavel).length,
    falsoDesconto: comFiltro.filter(v => v.filtro.nivel === 'falsoDesconto').length,
    semQuedaReal: comFiltro.filter(v => v.filtro.nivel === 'semQuedaReal').length,
    quedaReal: comFiltro.filter(v => v.filtro.julgavel && !v.filtro.nivel).length,
  };
  filtro.cortePctFalsoDesconto = comFiltro.length ? Math.round(1000 * filtro.falsoDesconto / comFiltro.length) / 10 : null;
  filtro.cortePctSemQuedaReal  = comFiltro.length ? Math.round(1000 * (filtro.falsoDesconto + filtro.semQuedaReal) / comFiltro.length) / 10 : null;
  const porLinha = {};
  for (const v of lista) if (v.linhas) porLinha[v.linhas.classe] = (porLinha[v.linhas.classe] || 0) + 1;
  return { dias, total: lista.length, porVeredito, filtro, porLinha,
    sinalizadosAntes: sinalizados.length,
    sinalizadoAntesMedianaMin: sinalizados.length ? sinalizados.map(v => v.sinalizadoAntesMin).sort((a, b) => a - b)[Math.floor(sinalizados.length / 2)] : null,
    passariamPorDia: Object.entries(_estado.passariamPorDia || {}).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([dia, v]) => ({ dia, ...v })),
    regras: _cfg.regras, lista };
}

export function vigiarProdutoDivulgado({ asin, loja, nome, url, preco, precoDe }) {
  if (!_cfg.vigilancia?.ativo) return { ok: false, motivo: 'vigilancia desligada' };
  if (!asin) return { ok: false, motivo: 'sem id de produto' };
  if (!_cfg.varredura.lojas.includes(loja)) {
    return { ok: false, motivo: loja + ' fora das lojas varridas' };
  }

  const existente = itemVitrine(asin);
  if (existente) {
    // So renova o carimbo de divulgacao; nada mais e tocado.
    salvarItemVitrine({ asin, divulgadoEm: new Date().toISOString() });
    return { ok: true, novo: false, motivo: 'ja vigiado' };
  }

  const vagas = _cfg.varredura.maximoVigiados - listarVitrine().length;
  if (vagas <= 0) {
    const liberadas = expurgarVigilancia({ forcar: 1 });
    if (!liberadas) return { ok: false, motivo: 'teto de vigiados atingido e nada expurgavel' };
  }

  salvarItemVitrine({
    asin, loja, nome: nome || '', url: url || '',
    preco: Number.isFinite(preco) ? preco : null,
    precoDe: Number.isFinite(precoDe) ? precoDe : null,
    origemSemeadura: 'divulgacao',
    divulgadoEm: new Date().toISOString(),
  });
  // Semeia o primeiro ponto da serie com o preco que motivou a divulgacao: sem
  // isto o produto entraria com serie vazia e levaria dias para poder opinar.
  registrarPreco(asin, { nome, loja, preco, precoDe, disponivel: true });
  gravarShardCorrente();
  console.log('[PRECOS] Vigilancia — ' + asin + ' (' + loja + ') entrou pela divulgacao.');
  return { ok: true, novo: true };
}

/**
 * Tira da varredura o que entrou por divulgacao e nao foi mais divulgado.
 * Item manual (sem origemSemeadura) e item semeado por EPC NAO sao expurgados:
 * eles estao ali por decisao explicita, nao por passagem.
 */
export function expurgarVigilancia({ forcar = 0, simular = false } = {}) {
  const limite = Date.now() - (_cfg.vigilancia?.expurgoDias ?? 60) * 86400000;
  const candidatos = listarVitrine()
    .filter(i => i.origemSemeadura === 'divulgacao')
    .map(i => ({ i, quando: Date.parse(i.divulgadoEm || i.criadoEm || 0) || 0 }))
    .filter(x => forcar ? true : x.quando < limite)
    .sort((a, b) => a.quando - b.quando);

  const alvos = forcar ? candidatos.slice(0, forcar) : candidatos;
  if (!simular) for (const { i } of alvos) removerItemVitrine(i.asin);
  if (alvos.length && !simular) {
    console.log('[PRECOS] Vigilancia — ' + alvos.length + ' produto(s) expurgado(s) por inatividade.');
  }
  return alvos.length;
}

/**
 * A camada de um item decide com que frequencia ele e relido. Quente = divulgado
 * ha pouco, le todo dia. Fria = a cauda, le 1x a cada friaCadaDias.
 * Item manual ou semeado por EPC e sempre quente: alguem o escolheu de proposito.
 */
function ehCamadaQuente(item) {
  if (item.origemSemeadura === 'captura') return false;
  // Radar do Keepa: quente nos 3 primeiros dias (a queda costuma durar pouco),
  // depois segue a regra da captura.
  if (item.origemSemeadura === 'keepa-radar') return (Date.now() - (Date.parse(item.capturadoEm || item.criadoEm || 0) || 0)) < 3 * 86400000;
  if (item.origemSemeadura !== 'divulgacao') return true;
  // Semeado por divulgacao mas curado pelo operador (nicho) ou em rotacao de
  // disparo manual: e base de trabalho diaria, precisa de leitura fresca.
  if (String(item.nicho || '').trim()) return true;
  const corte = Date.now() - _cfg.varredura.quenteDias * 86400000;
  const q = Math.max(Date.parse(item.divulgadoEm || item.criadoEm || 0) || 0,
                     Date.parse(item.ultimoDisparo || 0) || 0);
  return q >= corte;
}

/** Item frio ja lido dentro do intervalo da camada fria pode ser pulado. */
function friaJaLidaHoje(item) {
  const h = _hist[item.asin];
  if (item.origemSemeadura === 'captura' || item.origemSemeadura === 'keepa-radar') {
    // A captura atualiza ult.em; o que conta aqui e a ultima leitura NOSSA.
    const cc = _cfg.vigilancia?.captura || CFG_PADRAO.vigilancia.captura;
    const nova = (Date.now() - (Date.parse(item.criadoEm || 0) || 0)) < cc.diariaDias * 86400000;
    const intervalo = (nova ? 1 : _cfg.varredura.friaCadaDias) * 86400000 - 3600000;
    const ul = Date.parse(h?.ult?.leituraEm || h?.ult?.falhaEm || 0) || 0;
    return !!ul && (Date.now() - ul) < intervalo;
  }
  const carimbo = carimboUlt(h?.ult);
  const ultimo = carimbo ? Date.parse(carimbo) : 0;
  if (!ultimo) return false;
  return (Date.now() - ultimo) < _cfg.varredura.friaCadaDias * 86400000;
}

// Grava a leitura na serie e decide se vira candidato. Uma regra so para a
// varredura e para o radar do Keepa (avaliarAgoraAmazon).
function processarLeituraVarredura(item, leitura, resumo, aprovadosRodada) {
  // Cupom vigente AGORA, para a serie efetiva. Calculado na varredura porque
  // e aqui que se sabe qual era o cupom naquele instante — reconstruir isso
  // depois seria impossivel: cupom expira e some da base.
  let descontoAgora = 0;
  if (_cfg.publicacao.aplicarCupom && Number.isFinite(leitura.preco)) {
    try { descontoAgora = cupomVinculado(item, leitura.preco)?.desconto || 0; }
    catch (e) { descontoAgora = 0; }
  }
  // A loja tem uma oferta suspeita na frente (ML): o preco dela pode ja estar
  // na serie, de varreduras anteriores a trava. Sai antes de a leitura boa
  // entrar — registrarPreco guarda o MINIMO do dia e manteria o falso.
  if (leitura.ofertaSuspeita?.preco) {
    try {
      const ex = expurgarLeiturasDaSerie(item.asin, { preco: leitura.ofertaSuspeita.preco });
      if (ex.removidos?.length) resumo.expurgadas = (resumo.expurgadas || 0) + ex.removidos.length;
    } catch (e) { console.warn('[PRECOS] Expurgo de ' + item.asin + ' falhou:', e.message); }
    resumo.suspeitas = (resumo.suspeitas || 0) + 1;
  }
  registrarPreco(item.asin, {
    nome: leitura.titulo || item.nome, loja: item.loja,
    preco: leitura.preco, precoDe: leitura.precoDe, disponivel: leitura.disponivel,
    itemId: leitura.itemId || null,
    precoEfetivo: Number.isFinite(leitura.preco) ? leitura.preco - descontoAgora : null,
  });
  // Loja respondeu sem preco = sem oferta ativa. Marca para a ultima leitura
  // boa parar de se passar por preco atual (ver registrarSemOferta).
  if (!Number.isFinite(leitura.preco) || leitura.preco <= 0) {
    registrarSemOferta(item.asin, { nome: leitura.titulo || item.nome, loja: item.loja,
      motivo: 'loja respondeu sem preco (esgotado ou sem oferta ativa)' });
    resumo.semOferta = (resumo.semOferta || 0) + 1;
  }
  resumo.lidos++;

  // Estatistica do PRODUTO quando ha grupo: o gatilho compara contra o menor
  // preco historico entre as lojas, nao contra a historia daquela loja so.
  const stats = estatisticasParaGatilho(item);
  const { nicho, curado } = nichoDoProduto(item, leitura.titulo);
  const av = avaliar(item, leitura, stats, nicho, curado);
  // Nicho sem geral (cafe) sem trilha/grupo do nicho: a serie ja foi gravada
  // acima; o candidato nao entra na fila (nem card, nem aviso, nem radar).
  if (av.passou && nichoSoMonitora(item.nicho)) {
    registrarSemGrupo(av, item.origemSemeadura === 'keepa-radar' ? 'radar keepa' : 'varredura');
    Object.assign(av, { passou: false, semGrupoNicho: true, motivo: motivoSemGrupo(item.nicho) });
  }
  resumo.porMotivo[av.motivo] = (resumo.porMotivo[av.motivo] || 0) + 1;
  const soSerie = item.origemSemeadura === 'captura' && !_cfg.vigilancia?.captura?.geraCandidato;
  // Radar do Keepa: alem do avaliar, so vira candidato com as linhas de
  // preco dizendo imperdivel ou boa (queda real contra o preco cheio).
  if (av.passou && !soSerie && item.origemSemeadura === 'keepa-radar') {
    const barrarRadar = (m) => { resumo.radarBarrados = (resumo.radarBarrados || 0) + 1; resumo.porMotivo[m] = (resumo.porMotivo[m] || 0) + 1; };
    // Queda de 50%+ no radar = quase sempre preco de vitrine que ninguem
    // pagava (areia Maxxis R$ 841 -> R$ 188). Sai fora, sem card (21/11/2026).
    try {
      const tq = quedaAnormal({ asin: item.asin, preco: leitura.preco });
      if (tq.anormal) { barrarRadar('radar keepa: queda anormal (' + tq.quedaPct + '%)'); return; }
    } catch { /* sem serie: segue a regra */ }
    // Teto de candidatos por rodada (o /deal vem ordenado da maior queda).
    if (Number(resumo.limiteRadar) > 0 && aprovadosRodada.length >= Number(resumo.limiteRadar)) {
      barrarRadar('radar keepa: limite de ' + resumo.limiteRadar + ' por rodada'); return;
    }
    let cls = null;
    const pPago = Number.isFinite(av.precoEfetivo) && av.precoEfetivo > 0 ? Math.min(av.precoEfetivo, leitura.preco) : leitura.preco;
    try { cls = vereditoLinhas(item.asin, pPago)?.classe || null; } catch { cls = null; }
    if (cls !== 'imperdivel' && cls !== 'boa') {
      resumo.radarBarrados = (resumo.radarBarrados || 0) + 1;
      resumo.porMotivo['radar keepa: linhas ' + (cls || 'sem base')] = (resumo.porMotivo['radar keepa: linhas ' + (cls || 'sem base')] || 0) + 1;
      return;
    }
    av.origemRadar = 'keepa';
    av.classeLinhas = cls;
  }
  if (av.passou && !soSerie) { enfileirar(av); resumo.candidatos++; aprovadosRodada.push({ av, item }); }
}

// ── RADAR DO KEEPA (21/11/2026) ─────────────────────────────────────────────
/**
 * Produtos que o /deal do Keepa apontou com queda. Entram na vigilancia (origem
 * 'keepa-radar', fora da vitrine, geram candidato), o preco e lido agora na
 * Creators API e a leitura passa pela MESMA avaliacao da varredura — e, alem
 * dela, pelas linhas de preco (so imperdivel/boa). O candidato vai para a fila
 * do publicador, que decide modo, janela, cota e roteamento como sempre.
 */
export async function avaliarAgoraAmazon(itens, { origem = 'keepa-radar', maxCandidatos = null } = {}) {
  const resumo = { lidos: 0, falhas: 0, candidatos: 0, porMotivo: {}, erros: [], limiteRadar: Number(maxCandidatos) || null };
  const aprovados = [];
  const agora = new Date().toISOString();
  const alvo = [];
  for (const x of itens || []) {
    const asin = String(x?.asin || '').trim().toUpperCase();
    if (!RE_ASIN_AMAZON.test(asin)) continue;
    const vit = itemVitrine(asin);
    if (vit) { alvo.push(vit); continue; }
    let it = _capt[asin];
    if (!it) {
      it = _capt[asin] = { asin, loja: 'Amazon', nome: String(x.nome || '').slice(0, 120), url: 'https://www.amazon.com.br/dp/' + asin,
                           criadoEm: agora, capturadoEm: agora, capturas: 1, origemSemeadura: origem };
    } else {
      it.capturadoEm = agora;
      if (it.origemSemeadura === 'captura') it.origemSemeadura = origem;
    }
    alvo.push(it);
  }
  agendarGravarCapt();
  for (let i = 0; i < alvo.length; i += 10) {
    const lote = alvo.slice(i, i + 10);
    try {
      const mapa = await lerPrecosAmazon(lote);
      for (const item of lote) {
        const leitura = mapa.get(item.asin);
        if (!leitura) { resumo.falhas++; continue; }
        if (Number.isFinite(leitura.preco) && leitura.preco > 0) await confirmarCupomVinculadoNaPagina(item);
        try { processarLeituraVarredura(item, leitura, resumo, aprovados); }
        catch (e) { resumo.falhas++; if (resumo.erros.length < 10) resumo.erros.push({ asin: item.asin, erro: e.message }); }
      }
    } catch (e) {
      resumo.falhas += lote.length;
      if (resumo.erros.length < 10) resumo.erros.push({ erro: e.message });
    }
    if (i + 10 < alvo.length) await new Promise(r => setTimeout(r, _cfg.varredura.pausaMs));
  }
  podarFila();
  try { avisarCandidatos(aprovados); } catch (e) { /* aviso nunca segura o radar */ }
  gravarShardCorrente();
  gravar(ARQ_ESTADO, _estado);
  resumo.aprovados = aprovados.map(({ av }) => ({ asin: av.asin, nome: av.nome || null, preco: av.preco ?? null, classe: av.classeLinhas || null }));
  return resumo;
}

// ── VARREDURA ────────────────────────────────────────────────────────────────
export async function varrer({ manual = false } = {}) {
  if (_varrendo) return { ok: false, erro: 'varredura ja em andamento' };
  if (!manual && (!_cfg.ativo || _cfg.modo === 'off')) return { ok: false, erro: 'monitor desligado' };

  _varrendo = true;
  const t0 = Date.now();
  const resumo = { lidos: 0, falhas: 0, candidatos: 0, pulados: 0, porMotivo: {}, erros: [] };
  const aprovadosRodada = [];   // [{ av, item }] para o aviso consolidado

  // Grava a leitura na serie e decide se vira candidato. Compartilhado pelos
  // dois caminhos de leitura (lote da Amazon e item a item das outras lojas)
  // para que a REGRA seja uma so — duplicar isso seria criar duas verdades.
  const processar = (item, leitura) => processarLeituraVarredura(item, leitura, resumo, aprovadosRodada);

  const falhar = (item, msg) => {
    resumo.falhas++;
    if (resumo.erros.length < 15) resumo.erros.push({ asin: item.asin, nome: item.nome, erro: msg });
  };

  try {
    // CAMADAS: a lista completa nao cabe numa rodada horaria depois que a
    // vigilancia automatica enche a vitrine. Quente (divulgado ha pouco, mais
    // manual e EPC) le sempre; a cauda fria le 1x a cada friaCadaDias. Rodada
    // manual ignora a camada — quem clicou quer a leitura inteira.
    try { expurgarCaptura(); } catch (e) { /* expurgo nunca segura a varredura */ }
    const todos = itensMonitorados({ comCaptura: true });
    let itens = manual ? todos.filter(i => i.origemSemeadura !== 'captura')
      : todos.filter(i => ehCamadaQuente(i) || !friaJaLidaHoje(i));
    // Captura: teto por rodada, mais antigos (sem leitura) primeiro.
    const tetoCapt = _cfg.vigilancia?.captura?.porRodada ?? 300;
    const capt = itens.filter(i => i.origemSemeadura === 'captura')
      .sort((a, b) => (Date.parse(_hist[a.asin]?.ult?.leituraEm || 0) || 0) - (Date.parse(_hist[b.asin]?.ult?.leituraEm || 0) || 0));
    if (capt.length > tetoCapt) {
      const fora = new Set(capt.slice(tetoCapt).map(i => i.asin));
      itens = itens.filter(i => !fora.has(i.asin));
    }
    resumo.pulados = todos.length - itens.length;
    // A Amazon le de 10 em 10; as outras, uma por vez. Separar aqui e o que
    // permite cada API ser usada do jeito mais barato que ela oferece.
    const amazon = itens.filter(ehItemAmazon);
    const outros = itens.filter(i => !ehItemAmazon(i));
    console.log('[PRECOS] Varredura iniciada — ' + itens.length + ' de ' + todos.length
      + ' produto(s) (' + amazon.length + ' Amazon em lote, ' + outros.length
      + ' individuais' + (resumo.pulados ? ', ' + resumo.pulados + ' na camada fria' : '') + ').');

    // ── Amazon, em lotes de 10 ──
    for (let i = 0; i < amazon.length; i += 10) {
      const lote = amazon.slice(i, i + 10);
      try {
        const mapa = await lerPrecosAmazon(lote);
        for (const item of lote) {
          const leitura = mapa.get(item.asin);
          // ASIN que a API nao devolveu e falha DAQUELE item: produto retirado,
          // sem oferta ativa ou fora do catalogo. O lote segue.
          if (!leitura) {
            // So marca sem oferta quando a API RESPONDEU o lote (ha outros itens
            // no mapa) e este ASIN ja teve preco lido: e produto que saiu do ar.
            // Lote vazio e falha da chamada, e ASIN nunca lido pode ser so algo
            // que a API nao cobre — nenhum dos dois prova indisponibilidade.
            if (mapa.size > 0 && _hist[item.asin]?.ult?.em) {
              registrarSemOferta(item.asin, { nome: item.nome, loja: item.loja,
                motivo: 'ASIN nao retornado pela API da Amazon' });
              resumo.semOferta = (resumo.semOferta || 0) + 1;
            }
            else if (mapa.size > 0) {
              registrarFalhaLeitura(item.asin, { nome: item.nome, loja: item.loja,
                motivo: 'ASIN nao retornado pela API da Amazon' });
            }
            falhar(item, 'ASIN nao retornado pela API da Amazon'); continue;
          }
          if (Number.isFinite(leitura.preco) && leitura.preco > 0) await confirmarCupomVinculadoNaPagina(item);
          try { processar(item, leitura); }
          catch (e) { falhar(item, e.message); }
        }
      } catch (e) {
        // Falha de credencial ou da chamada inteira: o lote todo cai, mas a
        // varredura continua nas demais lojas.
        for (const item of lote) falhar(item, e.message);
      }
      if (i + 10 < amazon.length) await new Promise(r => setTimeout(r, _cfg.varredura.pausaMs));
    }

    // ── Shopee e Mercado Livre, item a item ──
    for (let i = 0; i < outros.length; i++) {
      const item = outros[i];
      try { processar(item, await lerPreco(item)); }
      catch (e) {
        if (e?.ofertaSuspeita?.preco) {
          resumo.suspeitas = (resumo.suspeitas || 0) + 1;
          try { expurgarLeiturasDaSerie(item.asin, { preco: e.ofertaSuspeita.preco }); } catch (e2) {}
        }
        if (e?.semOfertaLoja && _hist[item.asin]?.ult?.em) {
          // A loja respondeu e o produto nao esta la (Shopee: fora do catalogo
          // de afiliados) — mesmo tratamento do ASIN que some do lote da Amazon.
          registrarSemOferta(item.asin, { nome: item.nome, loja: item.loja, motivo: e.message });
          resumo.semOferta = (resumo.semOferta || 0) + 1;
        } else if (!falhaDeConfiguracao(e?.message)) {
          registrarFalhaLeitura(item.asin, { nome: item.nome, loja: item.loja, motivo: e?.message });
        }
        falhar(item, e.message);
      }
      // Pausa a cada lote: as APIs limitam por janela curta e nao adianta
      // correr — a varredura tem uma hora inteira para terminar.
      if ((i + 1) % _cfg.varredura.lote === 0) {
        await new Promise(r => setTimeout(r, _cfg.varredura.pausaMs));
      }
    }

    // Semeadura antes de fechar a rodada: produto novo entra na vitrine agora e
    // ja comeca a acumular serie na varredura seguinte.
    if (_cfg.desempenho.semear.ativo) {
      try {
        const s = semearVitrinePorDesempenho();
        resumo.semeados = s.cadastrados.length;
      } catch (e) { console.warn('[PRECOS] Semeadura falhou:', e.message); }
    }

    podarFila();
    try { resumo.avisados = avisarCandidatos(aprovadosRodada); }
    catch (e) { console.warn('[PRECOS] Aviso de candidatos falhou:', e.message); }
    _estado.ultimaVarredura = {
      em: new Date().toISOString(), duracaoSeg: Math.round((Date.now() - t0) / 1000),
      ...resumo,
    };
    // Sombra: quantos produtos passariam HOJE com as regras atuais. Guarda o
    // maximo do dia (a varredura roda varias vezes) por 30 dias — e a serie
    // "passariam por dia" da tela do vigia, recalculada so para o instante da
    // varredura, nunca retroativamente.
    try {
      const hoje = diaSP(Date.now());
      const sim = simular();
      _estado.passariamPorDia = _estado.passariamPorDia || {};
      const ant = _estado.passariamPorDia[hoje] || { passaram: 0, avaliados: 0, reprovados: {} };
      if (sim.passaram.length >= ant.passaram) {
        _estado.passariamPorDia[hoje] = { passaram: sim.passaram.length, avaliados: sim.total, reprovados: sim.reprovados };
      }
      const corte = diaSP(Date.now() - 30 * 86400000);
      for (const d of Object.keys(_estado.passariamPorDia)) if (d < corte) delete _estado.passariamPorDia[d];
    } catch (e) { console.warn('[PRECOS] Serie passariam/dia falhou:', e.message); }
    // So o shard do mes corrente: a varredura nunca acrescenta ponto em mes
    // fechado, entao reescrever os antigos seria reenviar dado identico.
    gravarShardCorrente();
    gravar(ARQ_ESTADO, _estado);
    // Expurgo roda no fim da varredura, nao num timer proprio: e o unico momento
    // em que a lista ja esta carregada e ninguem mais esta escrevendo nela.
    try { expurgarVigilancia(); } catch (e) { console.warn('[PRECOS] Expurgo falhou:', e.message); }

    console.log('[PRECOS] Varredura concluida em ' + Math.round((Date.now() - t0) / 1000) + 's — '
      + resumo.lidos + ' lido(s), ' + resumo.candidatos + ' candidato(s), ' + resumo.falhas + ' falha(s).');
    return { ok: true, ..._estado.ultimaVarredura, fila: _estado.fila.length };
  } finally {
    _varrendo = false;
  }
}

// ── AVISO DE CANDIDATOS ──────────────────────────────────────────────────────
// Texto puro (sem Markdown): o bot do Telegram manda sem parse_mode e o
// WhatsApp aceita o mesmo texto. Retorna quantos produtos entraram no aviso.
function brl(v) {
  return Number.isFinite(v) ? 'R$ ' + v.toFixed(2).replace('.', ',') : '—';
}

function avisarCandidatos(aprovados) {
  if (!_cfg.avisos?.candidatos || typeof _deps?.avisarCandidatos !== 'function') return 0;
  const agora = Date.now();
  const coolMs = _cfg.avisos.cooldownHoras * 3600000;
  // Limpa marcas vencidas para o estado nao crescer para sempre.
  for (const [a, ts] of Object.entries(_estado.avisados)) {
    if (agora - ts > coolMs) delete _estado.avisados[a];
  }
  let novos = aprovados.filter(({ av }) => !_estado.avisados[av.asin])
    .sort((x, y) => (y.av.score || 0) - (x.av.score || 0));
  // Modo on (29/10/2026, pedido do Davi): o publicador ja envia sozinho, entao
  // o bot so recebe o que ele NAO vai enviar — a queda anormal (travaQueda),
  // que fica na fila esperando o toque do operador no card.
  if (_cfg.modo === 'on') {
    const tq = _cfg.travaQueda || CFG_PADRAO.travaQueda;
    novos = novos.filter(({ av }) => tq.ativo !== false && Number(av.quedaPctBruto ?? av.quedaPct) >= tq.pct);
  }
  if (!novos.length) return 0;

  const MAX = 15;
  const linhas = novos.slice(0, MAX).map(({ av, item }) => {
    const nome = String(av.nome || item.nome || av.asin).slice(0, 90);
    const tag = av.nicho + (av.curado ? ' (curado)' : '');
    let l = '• [' + tag + '] ' + nome + ' — ' + av.loja + '\n'
      + '  ' + brl(av.preco) + ' | mediana 30d ' + brl(av.mediana30)
      + ' | queda ' + av.quedaPct + '%' + (av.recorde ? ' | menor preco 90d' : '');
    if (av.via === 'cupom') {
      l += '\n  via cupom ' + (av.cupom || '?') + ' -> ' + brl(av.precoEfetivo)
        + ' (sem cupom: ' + (av.quedaPctBruto ?? 0) + '%)';
    }
    if (item.url) l += '\n  ' + item.url;
    return l;
  });
  const extra = novos.length > MAX ? '\n\n+ ' + (novos.length - MAX) + ' outro(s) na fila do painel.' : '';
  const modo = _cfg.modo === 'on' ? 'modo on — queda anormal, so sai se voce aprovar no card'
    : _cfg.modo === 'sombra'
      ? (usarCards() ? 'modo sombra — so sai o que voce aprovar no card' : 'modo sombra — NAO serao enviados')
      : 'modo ' + _cfg.modo;
  const texto = '📉 Monitor de precos — ' + novos.length + ' produto(s) aptos a sair (' + modo + ')\n\n'
    + linhas.join('\n\n') + extra;

  for (const { av } of novos) _estado.avisados[av.asin] = agora;
  // Previas DEPOIS do resumo, em sequencia: no chat o resumo aparece primeiro e
  // cada previa logo abaixo, na mesma ordem de score.
  const nPrev = _cfg.avisos.previas ?? 0;
  Promise.resolve(_deps.avisarCandidatos(texto))
    .catch(e => console.warn('[PRECOS] Envio do aviso de candidatos falhou:', e.message))
    .then(() => nPrev > 0 ? enviarPrevias(novos.slice(0, nPrev)) : null)
    .catch(e => console.warn('[PRECOS] Previas falharam:', e.message));
  return novos.length;
}

/**
 * Monta a mensagem de cada candidato pelo MESMO caminho do disparo real
 * (montador da loja + template + cupom vinculado) e manda so para os admins do
 * bot.
 *
 * Com avisos.cards ligado (padrao), cada candidato vira CARD DE REVISAO: entra
 * na fila de aprovacao com os botoes de sempre e so sai se o operador tocar em
 * Enviar. Como pode sair de verdade, monta COM rastreio (igual ao disparo).
 * Sem cards — ou se o card nao puder ser criado — cai na previa so de leitura,
 * montada com rastrear:false: previa de produto que nunca sai nao pode ocupar
 * etiqueta do pool da Amazon. O link encurtado ir.ticapromos.com.br/... e
 * gerado so no envio, por grupo, nos dois casos.
 */
function usarCards() {
  return _cfg.avisos?.cards !== false && typeof _deps?.cardCandidato === 'function';
}

async function enviarPrevias(lista) {
  if (!lista.length) return;
  const cards = usarCards();
  if (!cards && typeof _deps?.previaCandidato !== 'function') return;
  const codigoCupom = _cfg.publicacao.aplicarCupom ? null : 'nenhum';
  const optsMontagem = cards ? {} : { rastrear: false };
  const montados = new Map();   // asin -> { o } | { erro }

  // Amazon em lote (uma chamada para ate 10 ASINs).
  const amz = lista.filter(({ item }) => ehItemAmazon(item));
  if (amz.length) {
    if (!credenciaisAmazonOk()) {
      for (const { av } of amz) montados.set(av.asin, { erro: 'Amazon nao configurada' });
    } else {
      // Cupom sem codigo nao confirmado na pagina (16/12/2026): o montador
      // recalcula o vinculado sozinho, entao esses itens vao em lote separado
      // com 'nenhum'. Candidato que so passou pelo cupom nao monta.
      const porCupom = new Map();   // codigoCupom -> [asin]
      for (const { av, item } of amz) {
        const cc = codigoCupom ?? await codigoCupomMontagemAmazon(item);
        if (dependiaDoCupomBloqueado(item, av)) { montados.set(av.asin, { erro: MOTIVO_CUPOM_NAO_CONFIRMADO }); continue; }
        if (!porCupom.has(cc)) porCupom.set(cc, []);
        porCupom.get(cc).push(av.asin);
      }
      for (const [cc, asins] of porCupom) {
        try {
          const m = await _deps.montarAmazon(asins, cc, optsMontagem);
          for (const o of m?.prontos || []) montados.set(o.asin, { o });
          for (const d of m?.descartados || []) montados.set(d.asin, { erro: d.motivo });
        } catch (e) { for (const a of asins) montados.set(a, { erro: e.message }); }
      }
    }
  }
  // Shopee e ML, item a item.
  for (const { av, item } of lista) {
    if (ehItemAmazon(item)) continue;
    try {
      let m = null;
      if (item.loja === 'Shopee') {
        m = credenciaisShopeeOk() ? await _deps.montarShopee([item], codigoCupom) : null;
        if (!m) { montados.set(av.asin, { erro: 'Shopee nao configurada' }); continue; }
      } else if (item.loja === 'Mercado Livre') {
        m = tokenAffOk() ? await _deps.montarMl([item], codigoCupom, optsMontagem) : null;
        if (!m) { montados.set(av.asin, { erro: 'Mercado Livre nao configurado' }); continue; }
      } else { montados.set(av.asin, { erro: 'loja fora do monitor: ' + item.loja }); continue; }
      const o = m?.prontos?.[0];
      montados.set(av.asin, o ? { o } : { erro: m?.descartados?.[0]?.motivo || 'produto descartado' });
    } catch (e) { montados.set(av.asin, { erro: e.message }); }
  }

  let i = 0;
  for (const { av, item } of lista) {
    i++;
    const r = montados.get(av.asin) || { erro: 'nao montado' };

    // ── CARD DE REVISAO ──
    if (cards && r.o) {
      try {
        const prep = await prepararOfertaMonitor(item, av, r.o);
        const c = await _deps.cardCandidato({
          oferta: prep.oferta, candidato: av,
          nichoCurado: prep.ehCurado ? String(item.nicho).trim() : null,
          espelhouNoGeral: prep.espelhouNoGeral,
          ttlHoras: _cfg.avisos.cardTtlHoras,
        });
        if (c?.ok || c?.duplicado) continue;   // card criado (ou ja havia um pendente)
        console.warn('[PRECOS] Card ' + av.asin + ' nao criado (' + (c?.erro || '?') + ') — vai como previa.');
      } catch (e) { console.warn('[PRECOS] Card ' + av.asin + ' falhou (' + e.message + ') — vai como previa.'); }
    }
    if (typeof _deps?.previaCandidato !== 'function') continue;

    const pctFmt = String(av.quedaPct).replace('.', ',');
    let cab = '👁 PRÉVIA ' + i + '/' + lista.length + ' — como sairia no grupo\n'
      + '[' + av.nicho + (av.curado ? ' · curado' : '') + '] queda ' + pctFmt + '% vs mediana 30d';
    if (r.o) {
      const precoAgora = r.o.produto?.preco;
      if (Number.isFinite(precoAgora) && Number.isFinite(av.preco) && Math.abs(precoAgora - av.preco) >= 0.01) {
        cab += '\n⚠ preço mudou desde a varredura: ' + brl(av.preco) + ' → ' + brl(precoAgora);
      }
      if (r.o.avisoCupom) cab += '\n⚠ ' + r.o.avisoCupom;
    }
    cab += '\n━━━━━━━━━━━━━━━\n';
    try {
      if (r.o) await _deps.previaCandidato({ texto: cab + r.o.mensagem, imagemUrl: r.o.produto?.imagemUrl || null });
      else await _deps.previaCandidato({ texto: cab + '✖ Não montou: ' + r.erro, imagemUrl: null });
    } catch (e) { console.warn('[PRECOS] Previa ' + av.asin + ' falhou:', e.message); }
  }
}

// Candidato repetido substitui o anterior: o preco de agora vale mais do que o
// preco de tres horas atras, e a fila nao pode crescer com o mesmo produto.
function enfileirar(av) {
  if (candidatoSoMonitora(av)) { registrarSemGrupo(av, 'fila'); return; }
  const reg = { ...av, em: new Date().toISOString() };
  const idx = _estado.fila.findIndex(f => f.asin === av.asin);
  if (idx >= 0) { _estado.fila[idx] = reg; return; }

  // Um candidato por PRODUTO. Sem isto, a mesma furadeira em tres lojas entra
  // tres vezes na fila e o publicador manda as tres — cada uma respeitando o
  // proprio espacamento, todas para o mesmo grupo de WhatsApp.
  if (reg.grupo) {
    const j = _estado.fila.findIndex(f => f.grupo === reg.grupo);
    if (j >= 0) {
      if ((reg.score || 0) > (_estado.fila[j].score || 0)) _estado.fila[j] = reg;
      return;
    }
  }
  _estado.fila.push(reg);
}

// Candidato velho e candidato mentiroso: o preco pode ter voltado. Vale ate a
// proxima varredura mais uma folga; passou disso, sai.
function podarFila() {
  const validadeMs = (_cfg.varredura.intervaloMin * 2 + 30) * 60000;
  const agora = Date.now();
  _estado.fila = _estado.fila
    .filter(f => (agora - Date.parse(f.em || 0)) < validadeMs)
    .filter(f => { if (!candidatoSoMonitora(f)) return true; registrarSemGrupo(f, 'fila antiga'); return false; })
    .sort((a, b) => (b.score || 0) - (a.score || 0));
}

// ── COTAS ────────────────────────────────────────────────────────────────────
function garantirCotasDoDia() {
  const dia = diaSP();
  if (_estado.cotas.dia !== dia) {
    _estado.cotas = { dia, porLoja: {}, porNicho: {}, radar: 0 };
  }
  return _estado.cotas;
}

function cotaDisponivel(loja, nicho, radar = false) {
  const c = garantirCotasDoDia();
  const limLoja  = _cfg.publicacao.cotaPorLoja?.[loja];
  const limNicho = _cfg.publicacao.cotaPorNicho?.[nicho];
  if (radar) {
    const limR = Number(_cfg.publicacao.cotaRadar ?? 5);
    if ((c.radar || 0) >= limR) return { ok: false, motivo: 'cota diaria do radar Keepa esgotada (' + limR + ')' };
  } else if (limLoja !== undefined && (c.porLoja[loja] || 0) >= limLoja)
    return { ok: false, motivo: 'cota diaria de ' + loja + ' esgotada (' + limLoja + ')' };
  if (limNicho !== undefined && (c.porNicho[nicho] || 0) >= limNicho)
    return { ok: false, motivo: 'cota diaria do nicho ' + nicho + ' esgotada (' + limNicho + ')' };
  return { ok: true };
}

function consumirCota(loja, nicho, radar = false) {
  const c = garantirCotasDoDia();
  if (radar) c.radar = (c.radar || 0) + 1;
  else c.porLoja[loja] = (c.porLoja[loja] || 0) + 1;
  c.porNicho[nicho] = (c.porNicho[nicho] || 0) + 1;
}

function dentroDaJanela(ts = Date.now()) {
  const agora = minutosSP(ts);
  for (const j of _cfg.publicacao.janelas) {
    const ini = hhmmParaMin(j.inicio), fim = hhmmParaMin(j.fim);
    if (ini === null || fim === null) continue;
    const dentro = ini <= fim ? (agora >= ini && agora <= fim) : (agora >= ini || agora <= fim);
    if (dentro) return true;
  }
  return false;
}

// ── PUBLICADOR ───────────────────────────────────────────────────────────────
/**
 * Acorda a cada minuto e, no maximo, publica UM item. Toda a decisao de "pode
 * agora?" mora aqui: modo, janela, espacamento, cota, WhatsApp conectado.
 *
 * A revalidacao do preco NAO e opcional: entre a varredura e o disparo podem
 * ter passado 40 minutos, e anunciar preco que nao existe mais e exatamente o
 * erro que este pipeline existe para evitar. Quem revalida e o proprio
 * montarOfertas*Vitrine, que consulta a API de novo no momento do envio.
 */
/**
 * Escolhe o proximo item a publicar. Duas filas na pratica, uma lista so:
 *
 *   CURADO  produto com nicho declarado. Vai para o grupo nichado sempre que ha
 *           queda — sem cota, no relogio curto. E o contrato do grupo: quem
 *           entrou no grupo de ferramentas espera receber TODA queda de
 *           ferramenta, e cota ali nao protege ninguem, so esvazia a promessa.
 *
 *   GERAL   todo o resto. Cota diaria por loja e por nicho, relogio longo.
 *
 * Os dois relogios sao independentes de proposito: uma rajada de bebidas no
 * grupo de bebidas nao pode consumir o slot que o grupo geral esperava, e uma
 * oferta no geral nao pode fazer o grupo de ferramentas esperar 45 minutos.
 */
function escolherDaFila() {
  const agora = Date.now();
  const cfgC = _cfg.publicacao.curado;
  const curadoLiberado = (agora - (_estado.ultimoEnvioCuradoEm || 0)) >= cfgC.intervaloMin * 60000;
  const geralLiberado  = (agora - (_estado.ultimoEnvioEm || 0)) >= _cfg.publicacao.intervaloMin * 60000;

  const bloqueios = [];
  // Queda anormal (travaQueda) nunca sai pelo publicador automatico: fica na
  // fila para o card de revisao do bot, onde o operador confere o preco.
  const tq = _cfg.travaQueda || CFG_PADRAO.travaQueda;
  const anormal = f => tq.ativo !== false && Number(f.quedaPctBruto ?? f.quedaPct) >= tq.pct;
  // Curados primeiro: sao os que tem hora marcada com um grupo que os espera.
  if (curadoLiberado) {
    // Nicho sem geral (cafe, grupo de teste) so pega o relogio curto depois dos
    // curados dos grupos de verdade: nao pode atrasar Bebidas/Ferramentas.
    const semGeral = f => nichoSemGeral(itemPublicavel(f.asin)?.nicho || f.nicho);
    const c = _estado.fila.find(f => f.curado && !anormal(f) && !semGeral(f))
      || _estado.fila.find(f => f.curado && !anormal(f));
    if (c) return { escolhido: c, viaCurado: true, bloqueios };
  }
  if (geralLiberado) {
    for (const f of _estado.fila) {
      if (f.curado) continue;   // curado nunca ocupa o slot do geral
      if (anormal(f)) { bloqueios.push('queda anormal (' + f.asin + ') aguardando revisao'); continue; }
      const c = cotaDisponivel(f.loja, f.nicho, f.origemRadar === 'keepa');
      if (c.ok) return { escolhido: f, viaCurado: false, bloqueios };
      bloqueios.push(c.motivo);
    }
  }
  return { escolhido: null, viaCurado: false, bloqueios };
}

async function tentarPublicar() {
  if (_publicando) return;
  if (!_cfg.ativo || _cfg.modo !== 'on') return;
  if (!_deps) return;
  if (!dentroDaJanela()) return;
  if (!_deps.whatsappPronto()) return;

  podarFila();
  if (!_estado.fila.length) return;

  _publicando = true;
  try {
    const { escolhido, viaCurado, bloqueios } = escolherDaFila();
    if (!escolhido) {
      if (bloqueios.length) console.log('[PRECOS] Fila do geral travada por cota — ' + [...new Set(bloqueios)].join('; '));
      return;
    }

    const item = itemPublicavel(escolhido.asin);
    if (!item) {
      removerDaFila(escolhido.asin);
      console.log('[PRECOS] Fora da fila: ' + (escolhido.nome || escolhido.asin)
        + ' — produto nao esta mais na vitrine nem na vigilancia de captura.');
      return;
    }
    if (nichoSoMonitora(item.nicho)) {
      removerDaFila(escolhido.asin);
      registrarSemGrupo(escolhido, 'publicador');
      registrarDisparo({ ...escolhido, ok: false, motivo: motivoSemGrupo(item.nicho) });
      gravar(ARQ_ESTADO, _estado);
      return;
    }

    if (escolhido.origemRadar === 'keepa' && _checaVendaRadar) {
      const v = await _checaVendaRadar(escolhido.asin);
      if (v && v.ok === false) {
        removerDaFila(escolhido.asin);
        registrarDisparo({ ...escolhido, ok: false, motivo: 'radar keepa: sem venda registrada em 90 dias' });
        console.log('[PRECOS] Fora da fila (radar): ' + escolhido.nome + ' — sem venda registrada em 90 dias ('
          + (v.vendas90 ?? 0) + ' sinal(is) de venda).');
        gravar(ARQ_ESTADO, _estado);
        return;
      }
    }

    let r;
    try {
      r = await dispararMonitorado(item, escolhido);
    } catch (e) {
      // Oferta que outro caminho acabou de mandar nos mesmos grupos: a trava de
      // repeticao recusa. Antes o item ficava na fila e o publicador tentava o
      // mesmo produto a cada minuto (23/11/2026, 08h15-08h33, 18 tentativas).
      // Nicho sem grupo cadastrado (e.semGrupoNicho) tambem sai da fila: em
      // 02/12/2026 um travesseiro curado como casa_limpeza (nicho sem trilha)
      // foi tentado a cada minuto das 8h as 17h e, como os curados vem primeiro,
      // nenhum outro candidato do monitor saiu o dia inteiro.
      if (e?.ofertaRepetida || e?.ofertaVencida || e?.semGrupoNicho) {
        r = { ok: false, motivo: e.message };
      } else {
        // Qualquer outro erro: tenta de novo, mas no maximo 3 vezes, para um
        // item com defeito nunca travar a fila inteira.
        escolhido.falhasPublicar = (escolhido.falhasPublicar || 0) + 1;
        if (escolhido.falhasPublicar < 3) throw e;
        r = { ok: false, motivo: e.message + ' (3 tentativas)' };
      }
    }
    removerDaFila(escolhido.asin);

    if (r.ok) {
      // Cota so e consumida por quem saiu no GERAL. Disparo que ficou dentro do
      // grupo nichado nao gasta a cota do grupo geral — se gastasse, um dia
      // movimentado de ferramentas mataria as ofertas do geral sem que uma
      // unica mensagem tivesse chegado la.
      if (r.espelhouNoGeral) consumirCota(escolhido.loja, escolhido.nicho, escolhido.origemRadar === 'keepa');
      if (viaCurado) _estado.ultimoEnvioCuradoEm = Date.now();
      if (!viaCurado || r.espelhouNoGeral) _estado.ultimoEnvioEm = Date.now();

      registrarDisparo({ ...escolhido, precoEnviado: r.preco, grupos: r.grupos,
                         cupom: r.cupom, espelhouNoGeral: !!r.espelhouNoGeral, ok: true });
      console.log('[PRECOS] Enviado: ' + (r.nome || escolhido.nome) + ' — R$ ' + r.preco
        + ' (' + escolhido.quedaPct + '% abaixo da mediana'
        + (escolhido.via === 'cupom' ? ' por CUPOM' : '') + ', nicho ' + escolhido.nicho
        + (escolhido.curado ? ', curado' : '')
        + (r.espelhouNoGeral ? ', nicho+geral' : (escolhido.curado ? ', so no nicho' : ''))
        + ', ' + r.grupos + ' grupo(s)).');
    } else {
      registrarDisparo({ ...escolhido, ok: false, motivo: r.motivo });
      console.log('[PRECOS] Descartado no disparo: ' + escolhido.nome + ' — ' + r.motivo);
    }
    gravar(ARQ_ESTADO, _estado);
  } catch (e) {
    console.error('[PRECOS] Erro no publicador:', e.message);
  } finally {
    _publicando = false;
  }
}

function removerDaFila(asin) {
  _estado.fila = _estado.fila.filter(f => f.asin !== asin);
}

// Produto que o publicador pode disparar: o da vitrine ou o da vigilancia de
// captura (onde moram os candidatos do radar do Keepa, fora da vitrine). Ate
// 22/11/2026 o publicador so procurava na vitrine: o candidato do radar nao era
// achado, saia da fila calado a cada minuto e nenhum chegou aos grupos.
// Checagem de venda do candidato do radar (registrada pelo keepa.js; sem ela,
// nada muda). Evita soltar produto que ninguem compra — importado sem ranking.
let _checaVendaRadar = null;
export function registrarChecagemVendaRadar(fn) { _checaVendaRadar = typeof fn === 'function' ? fn : null; }

function itemPublicavel(asin) {
  return itemVitrine(asin) || _capt[asin] || null;
}

function registrarDisparo(reg) {
  _estado.historicoDisparos.unshift({ ...reg, em: new Date().toISOString() });
  _estado.historicoDisparos = _estado.historicoDisparos.slice(0, 200);
}

/**
 * Monta e envia a oferta de um produto monitorado.
 *
 * Difere do disparo de lista num ponto que importa: a oferta sai COM categoria
 * classificada, e e isso que permite o roteamento por trilha mandar bebida para
 * o grupo de bebidas em vez de jogar tudo no geral.
 */
// Monta UM produto pelo montador da loja. `opts` so e repassado quando vem
// (rastrear:false na releitura de preco), para o disparo seguir identico.
// Cupom para a montagem da Amazon pelo monitor. O montador (montarAmazon =
// montarOfertasVitrine) recalcula o cupom vinculado a partir do item da vitrine
// por conta propria: cupom sem codigo nao confirmado na pagina vai como
// 'nenhum' para a oferta nunca sair com ele (16/12/2026).
async function codigoCupomMontagemAmazon(item) {
  if (!_cfg.publicacao.aplicarCupom) return 'nenhum';
  await confirmarCupomVinculadoNaPagina(item);
  return cupomVinculadoLiberado(item) ? null : 'nenhum';
}

const MOTIVO_CUPOM_NAO_CONFIRMADO = 'cupom sem codigo nao confirmado na pagina (a queda dependia dele)';
// Candidato que so passou pelo cupom vinculado sem codigo, agora sem confirmacao.
function dependiaDoCupomBloqueado(item, candidato) {
  return candidato?.via === 'cupom' && cupomExigePagina(item)
    && String(candidato.cupom || '').trim() === String(item.cupom || '').trim()
    && !cupomVinculadoLiberado(item);
}

async function montarItemMonitor(item, opts = null) {
  // null = o montador usa o cupom vinculado ao item (e nada alem dele);
  // 'nenhum' = sai sem cupom mesmo havendo vinculo.
  let codigoCupom = _cfg.publicacao.aplicarCupom ? null : 'nenhum';
  if (codigoCupom === null && ehItemAmazon(item)) codigoCupom = await codigoCupomMontagemAmazon(item);
  let montado;
  if (item.loja === 'Shopee') {
    if (!credenciaisShopeeOk()) return { ok: false, motivo: 'Shopee nao configurada' };
    montado = await _deps.montarShopee([item], codigoCupom);
  } else if (item.loja === 'Mercado Livre') {
    if (!tokenAffOk()) return { ok: false, motivo: 'Mercado Livre nao configurado (ML_AFF_TOKEN)' };
    montado = opts ? await _deps.montarMl([item], codigoCupom, opts) : await _deps.montarMl([item], codigoCupom);
  } else if (ehItemAmazon(item)) {
    if (!credenciaisAmazonOk()) return { ok: false, motivo: 'Amazon nao configurada' };
    // A montagem da Amazon recebe ASINs, nao o objeto do item — e a unica das
    // tres com essa assinatura.
    montado = opts ? await _deps.montarAmazon([item.asin], codigoCupom, opts) : await _deps.montarAmazon([item.asin], codigoCupom);
  } else {
    return { ok: false, motivo: 'loja fora do monitor: ' + item.loja };
  }
  const o = montado?.prontos?.[0];
  if (!o) return { ok: false, motivo: montado?.descartados?.[0]?.motivo || 'produto descartado' };
  return { ok: true, o };
}

export async function dispararMonitorado(item, candidato = {}) {
  // Nicho sem geral sem grupo do nicho: nunca sai pelo monitor, nem pelo botao
  // publicar da fila (nao ha para onde ir sem cair nos gerais).
  if (nichoSoMonitora(item?.nicho)) {
    registrarSemGrupo({ ...candidato, asin: item.asin, nome: candidato.nome || item.nome }, 'disparo');
    return { ok: false, semGrupoNicho: true, motivo: motivoSemGrupo(item.nicho) };
  }
  // Cupom sem codigo da Amazon: confere a pagina antes de montar; se a queda
  // do candidato vinha dele e a pagina nao confirma, nao publica.
  if (_cfg.publicacao.aplicarCupom && ehItemAmazon(item)) {
    await confirmarCupomVinculadoNaPagina(item);
    if (dependiaDoCupomBloqueado(item, candidato)) return { ok: false, motivo: MOTIVO_CUPOM_NAO_CONFIRMADO };
  }
  const mt = await montarItemMonitor(item);
  if (!mt.ok) return mt;
  const o = mt.o;

  // Segunda trava de preco: se entre a varredura e agora o preco subiu de volta,
  // a oferta morre aqui em vez de sair com desconto que nao existe mais.
  const precoAgora = o.produto?.preco;
  if (Number.isFinite(candidato.preco) && Number.isFinite(precoAgora)) {
    const subiu = (precoAgora - candidato.preco) / candidato.preco;
    if (subiu > 0.03) {
      return { ok: false, motivo: 'preco subiu de R$ ' + candidato.preco.toFixed(2)
        + ' para R$ ' + precoAgora.toFixed(2) + ' entre a varredura e o disparo' };
    }
  }

  const { oferta, ehCurado, espelhouNoGeral, nichoJunto } = await prepararOfertaMonitor(item, candidato, o);

  // somenteNicho corta os grupos gerais DENTRO do laco de envio: a mesma oferta,
  // um subconjunto de destinos. Sem esta opcao o envio e indivisivel e nao ha
  // como publicar no nicho segurando o geral.
  // Oferta do monitor nao tem grupo-fonte: o roteamento sozinho so acha as
  // trilhas gerais. "nicho+geral" precisa pedir a trilha do nicho (categoriaNicho),
  // senao sai so nos gerais — foi o que aconteceu em 19/11/2026 com o Mini Kart,
  // os LEGO, a Barbie e o vinho J.P. Chenet (log dizia nicho+geral, 30 grupos).
  const env = await _deps.enviarOferta(o.mensagem, null, oferta,
    !espelhouNoGeral ? { somenteNicho: true, categoriaNicho: String(item.nicho).trim() }
      : nichoJunto ? { categoriaNicho: nichoJunto } : {});
  marcarProdutoDisparado(item);
  return { ok: true, nome: o.nome, preco: o.produto.preco, grupos: env.enviados.length,
           cupom: o.cupom?.codigo || null, espelhouNoGeral, nichoJunto: nichoJunto || null };
}

// Marca o produto inteiro, nao so a loja que saiu: as outras lojas do mesmo
// produto entram no cooldown junto.
function marcarProdutoDisparado(item) {
  const gDisp = String(item?.grupo || '').trim();
  if (gDisp) for (const i of itensDoGrupo(gDisp)) marcarDisparo(i.asin);
  else marcarDisparo(item.asin);
}

/**
 * Objeto de oferta do monitor (o mesmo do disparo automatico e do card de
 * revisao) + a decisao de roteamento: curado vai ao nicho; so espelha no geral
 * com queda funda e cota.
 */
async function prepararOfertaMonitor(item, candidato, o) {
  // Curadoria vence o classificador tambem aqui: e 'categoria' + 'confianca'
  // que o roteamento por trilha le, entao e aqui que o produto curado ganha o
  // passaporte para o grupo nichado.
  const cls = String(item?.nicho || '').trim()
    ? { categoria: String(item.nicho).trim(), confianca: 1, sinal: 'curadoria' }
    : classificarProduto({ titulo: o.produto?.titulo || item.nome, asin: item.asin, loja: item.loja });

  // ── ESPELHO NO GERAL ──
  // Produto curado sai sempre no grupo do nicho. No grupo GERAL ele so entra se
  // o desconto for fundo o bastante para valer a interrupcao de quem nao pediu
  // por aquele nicho — o geral ja tem o radar inteiro alimentando ele, nao
  // precisa da queda de 15% numa parafusadeira.
  const ehCurado = !!String(item?.nicho || '').trim();
  const cfgCur = _cfg.publicacao.curado;
  const quedaPct = Number(candidato.quedaPct);
  let espelhouNoGeral = true;   // nao-curado sempre segue o roteamento normal
  if (ehCurado) {
    const fundo = Number.isFinite(quedaPct) && quedaPct >= cfgCur.espelharGeralPct;
    const temCota = !cfgCur.espelhoRespeitaCota
      || cotaDisponivel(item.loja, String(item.nicho).trim()).ok;
    // Nicho sem geral (cafe): so a trilha do proprio nicho, qualquer queda.
    espelhouNoGeral = fundo && temCota && !nichoSemGeral(item.nicho);
  }
  // Nicho que vai junto com o geral: curado espelhado leva o proprio nicho;
  // nao-curado leva o nicho do classificador quando a categoria e confiavel e
  // a curadoria do grupo de nicho aprova (mesma regra da captura).
  let nichoJunto = null;
  if (espelhouNoGeral) {
    if (ehCurado) nichoJunto = String(item.nicho).trim();
    else if (categoriaConfiavel(cls)) {
      try {
        const cur = avaliarCuradoriaNicho(cls.categoria, { titulo: o.produto?.titulo || item.nome,
          stats: { dias: Number(candidato.diasSerie ?? estatisticas(item.asin)?.dias ?? 0), quedaVsMediana: quedaPct } });
        if (cur.ok) nichoJunto = cls.categoria;
      } catch (e) { nichoJunto = null; }
    }
  }

  const oferta = {
    id: _deps.gerarId(),
    origem: 'monitor-precos',
    tipoConteudo: item.loja === 'Shopee' ? 'oferta_shopee'
                : item.loja === 'Mercado Livre' ? 'oferta_ml' : 'oferta_amazon',
    mensagemFormatada: o.mensagem,
    dadosExtraidos: {
      loja: o.produto.loja || item.loja, asin: o.asin, titulo: o.produto.titulo,
      preco: o.produto.preco, precoDe: o.produto.precoDe, desconto: o.produto.desconto,
      link: o.produto.link, cupom: o.cupom, precoFinal: o.precoFinal,
      precoDeReferencia: !!o.precoDeReferencia,
      imagemUrl: o.produto.imagemUrl || null,
      // Roteamento por trilha de nicho depende destes dois campos.
      categoria: cls.categoria || null,
      categoriaConfianca: cls.confianca || 0,
      // Rastro do porque esta oferta saiu — aparece no historico do painel.
      monitor: { quedaPct: candidato.quedaPct ?? null, mediana30: candidato.mediana30 ?? null,
                 min90: candidato.min90 ?? null, recorde: !!candidato.recorde,
                 // 'cupom' = a etiqueta nao mudou, quem caiu foi o que se paga.
                 via: candidato.via || 'preco',
                 precoEfetivo: candidato.precoEfetivo ?? null,
                 // Preco lido na varredura: o card compara com o da montagem.
                 precoVarredura: Number.isFinite(candidato.preco) ? candidato.preco : null,
                 nicho: candidato.nicho || null },
    },
    imagens: [],
  };

  try {
    const img = await _deps.baixarImagem(o.produto.imagemUrl);
    if (img) oferta.imagens = [img];
  } catch (e) {}

  return { oferta, ehCurado, espelhouNoGeral, nichoJunto, cls };
}

// ── CARD DE REVISAO (bot) ────────────────────────────────────────────────────
/**
 * Manda AGORA para o bot, como card, o que esta na fila do monitor (ou so os
 * ASINs pedidos) — ignora o cooldown do aviso. Serve para reaproveitar um
 * aviso que chegou antes de os cards existirem ou que se perdeu no chat.
 * Produto com card ja pendente nao duplica (criarCardMonitorPrecos barra).
 */
export async function cardsDaFila({ asins = null } = {}) {
  if (!_deps) return { ok: false, erro: 'monitor nao inicializado' };
  if (!usarCards()) return { ok: false, erro: 'cards desligados (avisos.cards=false)' };
  const filtro = Array.isArray(asins) && asins.length ? new Set(asins.map(String)) : null;
  const lista = _estado.fila
    .filter(f => !filtro || filtro.has(String(f.asin)))
    .map(f => ({ av: f, item: itemPublicavel(f.asin) }))
    .filter(x => x.item && !nichoSoMonitora(x.item.nicho));
  // ASIN pedido que ja saiu da fila (a varredura seguinte refaz a fila): o
  // candidato e remontado pela serie — preco de agora contra mediana 30d.
  if (filtro) {
    for (const asin of filtro) {
      if (lista.some(x => String(x.av.asin) === asin)) continue;
      const item = itemVitrine(asin);
      if (item && nichoSoMonitora(item.nicho)) continue;   // nicho sem geral sem grupo: sem card
      const st = item ? estatisticas(asin) : null;
      if (!item || !st || !Number.isFinite(st.ultimo) || !Number.isFinite(st.mediana30) || st.mediana30 <= 0) continue;
      const nicho = nichoDoProduto(item, _hist[asin]?.n).nicho;
      lista.push({ item, av: {
        asin, nome: item.nome, loja: item.loja, preco: st.ultimo,
        mediana30: st.mediana30, min90: st.min90,
        quedaPct: Math.round((1 - st.ultimo / st.mediana30) * 1000) / 10,
        recorde: ehRecordeEstrito(st.serie90, st.ultimo),
        nicho, curado: !!String(item.nicho || '').trim(), via: 'preco',
      } });
    }
  }
  lista.splice(15);
  if (!lista.length) return { ok: true, enviados: 0, fila: _estado.fila.length };
  const agora = Date.now();
  for (const { av } of lista) _estado.avisados[av.asin] = agora;
  gravar(ARQ_ESTADO, _estado);
  await enviarPrevias(lista);
  return { ok: true, enviados: lista.length, asins: lista.map(x => x.av.asin) };
}

/**
 * Segunda trava de preco do card: rele a loja (sem rastreio) antes do envio.
 * `subiu` quando o preco de agora passou 3% do preco do card — a mesma folga do
 * disparo automatico. Falha de leitura devolve ok:false e quem chama decide.
 */
export async function conferirPrecoCard(asin, precoCard) {
  const item = itemPublicavel(asin);
  if (!item) return { ok: false, motivo: 'produto saiu da vitrine' };
  if (!_deps) return { ok: false, motivo: 'monitor nao inicializado' };
  const mt = await montarItemMonitor(item, { rastrear: false });
  if (!mt.ok) return { ok: false, motivo: mt.motivo };
  const agora = Number(mt.o.produto?.preco);
  const base = Number(precoCard);
  const subiu = Number.isFinite(agora) && Number.isFinite(base) && base > 0 && (agora - base) / base > 0.03;
  return { ok: true, precoAgora: Number.isFinite(agora) ? agora : null, subiu };
}

/**
 * Card aprovado no bot/painel e enviado: conta como disparo do monitor —
 * cooldown do produto, cota (so quando saiu no geral), relogios e historico de
 * disparos, que e o que /monitor-precos/vereditos le.
 */
export function registrarEnvioCard(snap = {}, { grupos = null, preco = null, cupom = null } = {}) {
  const asin = snap.asin;
  if (!asin) return false;
  const item = itemVitrine(asin) || { asin, loja: snap.loja };
  marcarProdutoDisparado(item);
  const cand = _estado.fila.find(f => f.asin === asin) || snap;
  if (snap.espelhouNoGeral !== false) {
    consumirCota(item.loja || snap.loja, cand.nicho || snap.nicho, cand.origemRadar === 'keepa');
    _estado.ultimoEnvioEm = Date.now();
  }
  if (snap.curado) _estado.ultimoEnvioCuradoEm = Date.now();
  removerDaFila(asin);
  registrarDisparo({ ...cand, manual: true, viaCard: true, precoEnviado: preco, grupos,
                     cupom, espelhouNoGeral: snap.espelhouNoGeral !== false, ok: true });
  gravar(ARQ_ESTADO, _estado);
  return true;
}

// ── SIMULACAO (modo sombra em tela) ──────────────────────────────────────────
/**
 * Roda a avaliacao sobre a serie ja gravada, sem tocar em rede. Serve para o
 * operador mexer nas regras e ver na hora quantos produtos passariam — que e a
 * unica forma honesta de calibrar limiar sem cobaia no grupo.
 */
export function simular(regrasParciais = null) {
  const cfgAntes = _cfg;
  if (regrasParciais) _cfg = estruturarCfg({ ..._cfg, regras: regrasParciais });
  try {
    const saida = { passaram: [], reprovados: {}, total: 0 };
    for (const item of itensMonitorados()) {
      const h = _hist[item.asin];
      if (!h?.ult?.em) continue;
      saida.total++;
      const stats = estatisticas(item.asin);
      const { nicho } = nichoDoProduto(item, h.n);
      const av = avaliar(item, { preco: h.ult.preco, precoDe: h.ult.precoDe, disponivel: h.ult.disponivel }, stats, nicho);
      if (av.passou && nichoSoMonitora(item.nicho)) { av.passou = false; av.motivo = motivoSemGrupo(item.nicho); }
      if (av.passou) saida.passaram.push(av);
      else saida.reprovados[av.motivo] = (saida.reprovados[av.motivo] || 0) + 1;
    }
    saida.passaram.sort((a, b) => (b.score || 0) - (a.score || 0));
    return saida;
  } finally {
    _cfg = cfgAntes;
  }
}

// ── ESTADO PARA O PAINEL ─────────────────────────────────────────────────────
/** Quantos itens monitorados tem nicho declarado, por nicho. Diagnostico de
 *  curadoria: nicho com zero produto curado e grupo nichado que nunca vai
 *  receber nada do monitor. */
export function curadoriaPorNicho() {
  const out = {};
  for (const i of itensMonitorados()) {
    const n = String(i.nicho || '').trim();
    if (!n) continue;
    out[n] = (out[n] || 0) + 1;
  }
  return out;
}

export function estadoMonitorPrecos() {
  garantirCotasDoDia();
  podarFila();
  const itens = itensMonitorados();
  const comSerie = itens.filter(i => _hist[i.asin]?.ult?.em).length;
  const maduros = itens.filter(i => {
    const s = estatisticas(i.asin);
    return s && s.dias >= regraDoNicho('geral').maturidadeMinDias;
  }).length;

  return {
    config: _cfg,
    varrendo: _varrendo,
    ultimaVarredura: _estado.ultimaVarredura,
    monitorados: itens.length,
    comSerie,
    maduros,
    fila: _estado.fila,
    cotas: _estado.cotas,
    limites: { porLoja: _cfg.publicacao.cotaPorLoja, porNicho: _cfg.publicacao.cotaPorNicho },
    ultimoEnvioEm: _estado.ultimoEnvioEm || null,
    proximoEnvioLiberadoEm: (_estado.ultimoEnvioEm || 0) + _cfg.publicacao.intervaloMin * 60000,
    // Relogio do curado, separado: o painel precisa mostrar que o grupo nichado
    // pode disparar em 3 minutos mesmo com o geral travado por mais 40.
    ultimoEnvioCuradoEm: _estado.ultimoEnvioCuradoEm || null,
    proximoEnvioCuradoLiberadoEm: (_estado.ultimoEnvioCuradoEm || 0) + _cfg.publicacao.curado.intervaloMin * 60000,
    curadoria: curadoriaPorNicho(),
    curadosNaFila: _estado.fila.filter(f => f.curado).length,
    dentroDaJanela: dentroDaJanela(),
    historicoDisparos: _estado.historicoDisparos.slice(0, 50),
    lojasDisponiveis: LOJAS_MONITORAVEIS_PRECO,
    epc: estadoEpc(),
    semeados: listarVitrine().filter(i => i.origemSemeadura === 'epc').length,
  };
}

/** Nichos sem geral: vitrine, vigiados, trilha, envios e vereditos (GET /nicho-cafe). */
export function estadoNichosSemGeral() {
  const porNicho = {};
  for (const n of NICHOS_SEM_GERAL) {
    const tr = (() => { try { return trilhas().filter(t => t.categoria === n); } catch { return []; } })();
    const disp = (_estado.historicoDisparos || []).filter(d => String(d.nicho || '').trim().toLowerCase() === n);
    porNicho[n] = { naVitrine: 0, vigiados: 0, comSerie: 0,
      trilhas: tr.map(t => ({ id: t.id, nome: t.nome, destinos: t.destinos.length })),
      temGrupo: nichoTemGrupo(n),
      enviosMonitor: disp.filter(d => d.ok).length,
      disparosSemGrupo: disp.filter(d => !d.ok && /sem grupo/.test(String(d.motivo || ''))).length,
      naFila: (_estado.fila || []).filter(f => String(itemPublicavel(f.asin)?.nicho || '').trim().toLowerCase() === n).length,
      cotaDia: _estado.cotas?.porNicho?.[n] || 0 };
  }
  const chave = i => String(i?.nicho || '').trim().toLowerCase();
  for (const i of listarVitrine()) if (porNicho[chave(i)]) porNicho[chave(i)].naVitrine++;
  const mon = itensMonitorados();
  for (const i of mon) {
    const p = porNicho[chave(i)];
    if (!p) continue;
    p.vigiados++;
    if (_hist[i.asin]?.ult?.em) p.comSerie++;
  }
  return { nichos: NICHOS_SEM_GERAL.slice(), porNicho, vereditosSemGrupoDesdeBoot: _semGrupoVereditos,
    ultimosSemGrupo: _semGrupoUltimos.slice(), vigiadosTotal: mon.length,
    maximoVigiados: _cfg.varredura.maximoVigiados, lojasVarridas: _cfg.varredura.lojas.slice(),
    monitor: { ativo: !!_cfg.ativo, modo: _cfg.modo }, calibragemCafe: _cfg.calibragemCafe || null,
    regraCafe: _cfg.regras.porNicho?.cafe || null, cotaCafe: _cfg.publicacao.cotaPorNicho?.cafe ?? null };
}

/** Lista de monitorados com estatistica — a tabela principal da aba. */
export function listarMonitorados() {
  return itensMonitorados()
    .map(i => {
      const s = estatisticas(i.asin);
      const h = _hist[i.asin];
      const { nicho, curado } = nichoDoProduto(i, h?.n);
      return {
        asin: i.asin, nome: h?.n || i.nome, loja: i.loja, nicho, curado,
        grupo: String(i.grupo || '').trim() || null,
        melhorDoGrupo: h?.ult?.preco ? ehMelhorDoGrupo(i, h.ult.preco) : null,
        precoAtual: h?.ult?.preco ?? null,
        lidoEm: h?.ult?.em ?? null,
        disponivel: h?.ult?.disponivel ?? null,
        semOfertaDesde: h?.ult?.disponivel === false ? (h.ult.semOfertaDesde || null) : null,
        semOfertaEm: h?.ult?.disponivel === false ? (h.ult.semOfertaEm || null) : null,
        dias: s?.dias || 0,
        min90: s?.min90 ?? null,
        max90: s?.max90 ?? null,
        mediana30: s?.mediana30 ?? null,
        quedaPct: (s?.mediana30 && h?.ult?.preco)
          ? Math.round((1 - h.ult.preco / s.mediana30) * 1000) / 10 : null,
        ultimoDisparo: i.ultimoDisparo || null,
      };
    })
    .sort((a, b) => (b.quedaPct ?? -999) - (a.quedaPct ?? -999));
}

/**
 * Ranking do ledger para o painel: o que paga por clique e o que so consome.
 * `naVitrine` diz se o produto ja esta sendo vigiado — e a lista de compras da
 * curadoria manual para o que ainda nao esta.
 */
/** Ids marcados como isca, para o painel poder sinalizar na tabela. */
export function listarIscas() { return _cfg.desempenho.iscas.slice(); }

export function rankingEpc({ limite = 100 } = {}) {
  const naVitrine = new Set(listarVitrine().map(i => String(i.asin)));
  const sc = _cfg.desempenho.score;
  return Object.values(_epc?.produtos || {})
    .filter(p => p.cliques > 0)
    .sort((a, b) => (b.comissao || 0) - (a.comissao || 0))
    .slice(0, limite)
    .map(p => ({
      asin: p.asin, nome: p.nome, categoria: p.categoria || '',
      cliques: p.cliques, pedidos: p.pedidos, comissao: p.comissao,
      epc: p.epc, conversao: p.conversao, ticket: p.ticket,
      naVitrine: naVitrine.has(p.asin),
      vetado: p.cliques >= sc.cliquesParaVeto && p.epc < sc.epcVeto,
      // Conversao acima de 100% e venda indireta: comprado sem ter sido
      // divulgado. E o sinal mais forte de demanda que este relatorio da.
      indireta: (p.conversao ?? 0) > 100,
    }));
}

/** Descarta um candidato manualmente (o operador viu e nao quer). */
export function descartarCandidato(asin) {
  const antes = _estado.fila.length;
  removerDaFila(asin);
  gravar(ARQ_ESTADO, _estado);
  return antes !== _estado.fila.length;
}

/** Publica um candidato AGORA, ignorando janela e espacamento (nao a cota). */
export async function publicarAgora(asin) {
  const cand = _estado.fila.find(f => f.asin === asin);
  const item = itemPublicavel(asin);
  if (!item) return { ok: false, motivo: 'produto nao esta na vitrine nem na vigilancia de captura' };
  if (!_deps) return { ok: false, motivo: 'monitor nao inicializado' };
  if (!_deps.whatsappPronto()) return { ok: false, motivo: 'WhatsApp nao conectado' };

  const r = await dispararMonitorado(item, cand || {});
  removerDaFila(asin);
  if (r.ok) {
    const nicho = cand?.nicho || nichoDoProduto(item, _hist[asin]?.n).nicho;
    consumirCota(item.loja, nicho, cand?.origemRadar === 'keepa');
    _estado.ultimoEnvioEm = Date.now();
    registrarDisparo({ ...(cand || { asin, nome: item.nome, loja: item.loja }), manual: true,
                       precoEnviado: r.preco, grupos: r.grupos, cupom: r.cupom, ok: true });
  } else {
    registrarDisparo({ ...(cand || { asin, nome: item.nome, loja: item.loja }), manual: true, ok: false, motivo: r.motivo });
  }
  gravar(ARQ_ESTADO, _estado);
  return r;
}

// ── BOOT ─────────────────────────────────────────────────────────────────────
function reprogramarVarredura() {
  if (_timerVarredura) clearInterval(_timerVarredura);
  _timerVarredura = null;
  if (!_cfg.ativo || _cfg.modo === 'off') return;
  _timerVarredura = setInterval(() => {
    varrer().catch(e => console.error('[PRECOS] Varredura falhou:', e.message));
  }, _cfg.varredura.intervaloMin * 60000);
}

/**
 * deps: { enviarOferta, montarShopee, montarMl, montarAmazon, baixarImagem,
 *         gerarId, whatsappPronto }
 * Injecao em vez de import para nao criar ciclo com server.js.
 */
export function iniciarMonitorPrecos(deps) {
  _deps = deps;
  carregarMonitorPrecos();
  registrarSeloPreco(diasComoMenorPreco);
  registrarSeloQueda(quedaVsHabitual);
  registrarSeloLinhas(seloDasLinhas);
  // Shard tem nome dinamico e nao entra na varredura do boot do sync: num
  // volume novo do Railway o disco esta vazio e a serie inteira mora so no
  // repo. Sem esta restauracao, a primeira gravacao do mes subiria um shard
  // com um dia de serie por cima do que ja estava la.
  restaurarShardsDePrecos()
    .catch(e => console.error('[PRECOS] Restauracao de shards falhou:', e.message));
  reprogramarVarredura();
  // Publicador roda sempre: e ele que respeita o modo, entao ligar/desligar em
  // tela tem efeito imediato sem reprogramar timer.
  setInterval(() => { tentarPublicar().catch(e => console.error('[PRECOS] Publicador:', e.message)); }, 60000);
  // Primeira varredura 2 min depois do boot: o WhatsApp e as credenciais ainda
  // estao subindo no instante zero.
  if (_cfg.ativo && _cfg.modo !== 'off') {
    setTimeout(() => { varrer().catch(() => {}); }, 120000);
  }
  console.log('[PRECOS] Monitor de precos inicializado.');
}
