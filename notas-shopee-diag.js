// ── DIAGNÓSTICO DA NOTA PARA A PRÓPRIA SHOPEE (08/12/2026) ───────────────────
// O Davi emite, todo mês, dois tipos de nota da Shopee:
//   1) as dos vendedores (comissão extra de vendedor, relatório mensal pela
//      extensão, por "mês de conclusão" do pedido — completedMonth);
//   2) uma para a própria Shopee (comissão paga pela Shopee). A de nov/2026 foi
//      R$ 1.845,12, emitida como avulsa com o valor digitado.
// Para automatizar a 2ª, é preciso descobrir qual número da Open API de
// afiliados bate com ela. Hipótese: soma da comissão da Shopee (por item) dos
// pedidos CONCLUÍDOS no mês; e a comissão de vendedor desses mesmos pedidos =
// total das notas de vendedores do mês.
//
// A introspecção GraphQL (__schema/__type) não responde nessa API e campo
// inexistente derruba a consulta inteira — então os campos são descobertos por
// sondagem (um pedido limit:1 por campo candidato, com try/catch).
//
// SÓ LEITURA: não emite nada e não grava no estado das notas.

const CAMPOS_NO = ['totalCommission', 'sellerCommission', 'shopeeCommissionCapped', 'netCommission', 'capCommission',
  'mcnManagementFee', 'purchaseTime', 'conversionId', 'conversionStatus', 'buyerType', 'device', 'referrer'];
const CAMPOS_PEDIDO = ['orderId', 'orderStatus', 'shopType'];
const CAMPOS_ITEM = ['itemTotalCommission', 'itemSellerCommission', 'itemShopeeCommissionCapped', 'itemSellerCommissionRate',
  'itemShopeeCommissionRate', 'actualAmount', 'refundAmount', 'completeTime', 'fraudStatus', 'displayItemStatus',
  'itemNotes', 'shopId', 'shopName', 'channelType', 'attributionType'];

const NUM_NO = ['totalCommission', 'sellerCommission', 'shopeeCommissionCapped', 'netCommission', 'capCommission', 'mcnManagementFee'];
const NUM_ITEM = ['itemTotalCommission', 'itemSellerCommission', 'itemShopeeCommissionCapped', 'actualAmount', 'refundAmount'];

const dormir = (ms) => new Promise(ok => setTimeout(ok, ms));
const centavos = (x) => Math.round((parseFloat(x || 0) || 0) * 100);
const msgCurta = (e) => String((e && e.message) || e || '').slice(0, 80);

function limitesMes(mesId) {
  const ano = Number(String(mesId).slice(0, 4)), mes = Number(String(mesId).slice(4, 6));
  if (!ano || !mes || mes < 1 || mes > 12) throw new Error('mes inválido (AAAAMM): ' + mesId);
  const ini = Date.UTC(ano, mes - 1, 1, 3) / 1000;
  const fim = Date.UTC(ano, mes, 1, 3) / 1000 - 1;
  return { ano, mes, ini, fim };
}

function emSegundos(v) {
  const n = Number(v);
  if (!n) return 0;
  return n > 1e12 ? Math.floor(n / 1000) : n;
}

// Agregação pura. filtroItem(item, pedido, no) → true para contar o item.
// Com filtro, somaNo não se aplica (fica {}).
export function agregar(nodes, filtroItem = null) {
  const out = { conversoes: 0, pedidos: 0, itens: 0, somaNo: {}, somaItem: {}, porStatusPedido: {}, porStatusItem: {}, porFraude: {} };
  const cNo = {}, cItem = {};
  const grupos = { porStatusPedido: {}, porStatusItem: {}, porFraude: {} };
  const somarItem = (acc, it) => { for (const k of NUM_ITEM) if (it[k] !== undefined) acc[k] = (acc[k] || 0) + centavos(it[k]); };
  const noGrupo = (tab, chave, it) => {
    const g = tab[chave] || (tab[chave] = { itens: 0, c: {} });
    g.itens++; somarItem(g.c, it);
  };
  for (const no of nodes || []) {
    let contouAlgo = false;
    for (const ped of no.orders || []) {
      let contouPedido = false;
      for (const it of ped.items || []) {
        if (filtroItem && !filtroItem(it, ped, no)) continue;
        contouPedido = true;
        out.itens++;
        somarItem(cItem, it);
        noGrupo(grupos.porStatusPedido, String(ped.orderStatus ?? '(sem)'), it);
        if ('displayItemStatus' in it) noGrupo(grupos.porStatusItem, String(it.displayItemStatus ?? '(sem)'), it);
        if ('fraudStatus' in it) noGrupo(grupos.porFraude, String(it.fraudStatus ?? '(sem)'), it);
      }
      if (contouPedido || !filtroItem) { out.pedidos++; contouAlgo = true; }
    }
    if (contouAlgo || !filtroItem) {
      out.conversoes++;
      if (!filtroItem) for (const k of NUM_NO) if (no[k] !== undefined) cNo[k] = (cNo[k] || 0) + centavos(no[k]);
    }
  }
  const reais = (o) => { const r = {}; for (const k of Object.keys(o)) r[k] = o[k] / 100; return r; };
  out.somaNo = reais(cNo);
  out.somaItem = reais(cItem);
  for (const tab of Object.keys(grupos)) {
    for (const [k, g] of Object.entries(grupos[tab])) out[tab][k] = { itens: g.itens, somaItem: reais(g.c) };
  }
  return out;
}

export async function diagnosticoComissaoShopee(mesId, { chamarShopee, log = console.log, mesesAtras = 3 } = {}) {
  const t0 = Date.now();
  try {
    if (typeof chamarShopee !== 'function') throw new Error('chamarShopee ausente');
    const { ano, mes, ini, fim } = limitesMes(mesId);
    // chamarShopee (radar-shopee.js) já devolve o objeto `data` e lança em `errors`.
    const gql = (q) => chamarShopee(q);
    log('[NFSE-DIAG] ' + mesId + ' início (ini=' + ini + ', fim=' + fim + ')');

    // ── Sondagem ──
    const sondaIni = fim - 7 * 86400;
    const base = (sel, args) => `{ conversionReport(${args || `purchaseTimeStart:${sondaIni}, purchaseTimeEnd:${fim}`}, limit:1) { nodes { ${sel} } } }`;
    const campos = { no: [], pedido: [], item: [] };
    const recusados = {};
    const sondar = async (nome, q) => {
      try { await gql(q); return true; }
      catch (e) { recusados[nome] = msgCurta(e); return false; }
      finally { await dormir(250); }
    };
    for (const c of CAMPOS_NO) if (await sondar(c, base(c))) campos.no.push(c);
    for (const c of CAMPOS_PEDIDO) if (await sondar('orders.' + c, base(`orders { ${c} }`))) campos.pedido.push(c);
    for (const c of CAMPOS_ITEM) if (await sondar('items.' + c, base(`orders { items { ${c} } }`))) campos.item.push(c);
    const aceitaCompleteTime = await sondar('completeTimeStart', base('totalCommission', `completeTimeStart:${ini}, completeTimeEnd:${fim}`));
    const temValidatedReport = await sondar('validatedReport', '{ validatedReport(limit:1) { nodes { totalCommission } } }');
    log('[NFSE-DIAG] ' + mesId + ' campos aceitos: ' + JSON.stringify(campos) + ' completeTime=' + aceitaCompleteTime + ' validatedReport=' + temValidatedReport);

    // ── Seleção com todos os campos aceitos ──
    const partes = [...campos.no];
    if (campos.pedido.length || campos.item.length) {
      const sub = [...campos.pedido];
      if (campos.item.length) sub.push(`items { ${campos.item.join(' ')} }`);
      partes.push(`orders { ${sub.join(' ')} }`);
    }
    if (!partes.length) partes.push('purchaseTime');
    const selecao = partes.join(' ');

    const coletar = async (rotulo, args) => {
      const nodes = []; let scrollId = null, paginas = 0;
      do {
        const sc = scrollId ? `, scrollId:"${scrollId}"` : '';
        const d = await gql(`{ conversionReport(${args}, limit:500${sc}) { nodes { ${selecao} } pageInfo { hasNextPage scrollId } } }`);
        const rep = d && d.conversionReport;
        if (!rep) throw new Error('conversionReport vazio');
        nodes.push(...(rep.nodes || []));
        paginas++;
        scrollId = rep.pageInfo && rep.pageInfo.hasNextPage ? rep.pageInfo.scrollId : null;
        if (scrollId) await dormir(300);
      } while (scrollId && paginas < 120);
      log('[NFSE-DIAG] ' + mesId + ' ' + rotulo + ': ' + paginas + ' página(s), ' + nodes.length + ' conversão(ões)');
      return { nodes, paginas };
    };

    // Passada A: compras feitas no mês.
    let porCompra;
    try {
      const { nodes, paginas } = await coletar('porCompra', `purchaseTimeStart:${ini}, purchaseTimeEnd:${fim}`);
      porCompra = Object.assign(agregar(nodes), { paginas });
    } catch (e) { porCompra = { erro: msgCurta(e) }; }

    // Passada B: pedidos concluídos no mês.
    let porConclusao;
    try {
      if (aceitaCompleteTime) {
        const { nodes, paginas } = await coletar('porConclusao', `completeTimeStart:${ini}, completeTimeEnd:${fim}`);
        porConclusao = Object.assign(agregar(nodes), { metodo: 'filtro-api', paginas });
      } else if (campos.item.includes('completeTime')) {
        const iniLargo = Date.UTC(ano, mes - 1 - mesesAtras, 1, 3) / 1000;
        const { nodes, paginas } = await coletar('porConclusao', `purchaseTimeStart:${iniLargo}, purchaseTimeEnd:${fim}`);
        const filtro = (it) => { const t = emSegundos(it.completeTime); return t >= ini && t <= fim; };
        porConclusao = Object.assign(agregar(nodes, filtro), { metodo: 'filtro-codigo', paginas });
        porConclusao.somaNo = {};
      } else {
        porConclusao = { indisponivel: true, metodo: 'filtro-codigo', paginas: 0 };
      }
    } catch (e) { porConclusao = { erro: msgCurta(e), metodo: aceitaCompleteTime ? 'filtro-api' : 'filtro-codigo' }; }

    const duracaoMs = Date.now() - t0;
    log('[NFSE-DIAG] ' + mesId + ' fim em ' + Math.round(duracaoMs / 1000) + ' s');
    return { ok: true, mes: mesId, em: new Date().toISOString(), duracaoMs, campos, recusados, aceitaCompleteTime, temValidatedReport, porCompra, porConclusao };
  } catch (e) {
    return { ok: false, mes: mesId, erro: (e && e.message) || String(e) };
  }
}
