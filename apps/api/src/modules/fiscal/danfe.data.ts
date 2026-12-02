import { XMLParser } from 'fast-xml-parser';
import { Errors } from '../../lib/errors.js';

/**
 * Dados do DANFE lidos do XML autorizado (nfeProc). O DANFE do sistema é desenhado a partir do XML,
 * então reflete exatamente a nota que a SEFAZ autorizou (nada é recalculado).
 */
export interface DanfeData {
  ambiente: '1' | '2';
  chave: string; numero: string; serie: string; tipo: string; natureza: string; emissao: string; saida: string | null;
  protocolo: string | null; protocoloEm: string | null; crt: string | null;
  emit: { nome: string; fantasia: string | null; doc: string; ie: string | null; iest: string | null; endereco: string; bairro: string | null; municipio: string; uf: string; cep: string | null; fone: string | null };
  dest: { nome: string; doc: string; ie: string | null; endereco: string; bairro: string | null; municipio: string; uf: string; cep: string | null; fone: string | null };
  dups: { numero: string; vencimento: string; valor: string }[];
  total: Record<'vBC' | 'vICMS' | 'vBCST' | 'vST' | 'vProd' | 'vFrete' | 'vSeg' | 'vDesc' | 'vOutro' | 'vIPI' | 'vNF' | 'vPIS' | 'vCOFINS' | 'vTotTrib' | 'vII', string>;
  transp: { modFrete: string; nome: string | null; doc: string | null; ie: string | null; endereco: string | null; municipio: string | null; uf: string | null; placa: string | null; placaUf: string | null; antt: string | null;
    volumes: { qtd: string | null; especie: string | null; marca: string | null; numeracao: string | null; pesoB: string | null; pesoL: string | null } | null };
  itens: { codigo: string; ean: string | null; descricao: string; ncm: string; cst: string; cfop: string; un: string; qtd: string; vUnit: string; vTotal: string; vDesc: string; vBC: string; vICMS: string; vIPI: string; pICMS: string; pIPI: string }[];
  infCpl: string | null; infFisco: string | null;
}

const arr = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const str = (v: unknown): string | null => (v === undefined || v === null || v === '' ? null : String(v));
const n = (v: unknown) => str(v) ?? '0.00';
type X = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export function parseDanfeXml(xml: string): DanfeData {
  const p = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@', parseTagValue: false, trimValues: true });
  const root = p.parse(xml) as X;
  const proc = root.nfeProc ?? root;
  const inf: X | undefined = proc.NFe?.infNFe;
  if (!inf) throw Errors.businessRule('XML da NF-e inválido.');
  const ide = inf.ide ?? {}; const emit = inf.emit ?? {}; const dest = inf.dest ?? {};
  const ee = emit.enderEmit ?? {}; const ed = dest.enderDest ?? {};
  const prot = proc.protNFe?.infProt ?? {};
  const tot = inf.total?.ICMSTot ?? {};
  const tr = inf.transp ?? {}; const ta = tr.transporta ?? {}; const vol = arr(tr.vol)[0] as X | undefined;
  const line = (e: X) => [e.xLgr, e.nro, e.xCpl].map(str).filter(Boolean).join(', ');
  return {
    ambiente: String(ide.tpAmb ?? '1') === '2' ? '2' : '1',
    chave: String(prot.chNFe ?? String(inf['@Id'] ?? '').replace(/^NFe/, '')),
    numero: String(ide.nNF ?? ''), serie: String(ide.serie ?? ''), tipo: String(ide.tpNF ?? '1'), natureza: String(ide.natOp ?? ''),
    emissao: String(ide.dhEmi ?? ''), saida: str(ide.dhSaiEnt),
    protocolo: str(prot.nProt), protocoloEm: str(prot.dhRecbto), crt: str(emit.CRT),
    emit: { nome: String(emit.xNome ?? ''), fantasia: str(emit.xFant), doc: String(emit.CNPJ ?? emit.CPF ?? ''), ie: str(emit.IE), iest: str(emit.IEST),
      endereco: line(ee), bairro: str(ee.xBairro), municipio: String(ee.xMun ?? ''), uf: String(ee.UF ?? ''), cep: str(ee.CEP), fone: str(ee.fone) },
    dest: { nome: String(dest.xNome ?? ''), doc: String(dest.CNPJ ?? dest.CPF ?? dest.idEstrangeiro ?? ''), ie: str(dest.IE),
      endereco: line(ed), bairro: str(ed.xBairro), municipio: String(ed.xMun ?? ''), uf: String(ed.UF ?? ''), cep: str(ed.CEP), fone: str(ed.fone) },
    dups: arr(inf.cobr?.dup as X | X[] | undefined).map((d) => ({ numero: String(d.nDup ?? ''), vencimento: String(d.dVenc ?? ''), valor: n(d.vDup) })),
    total: { vBC: n(tot.vBC), vICMS: n(tot.vICMS), vBCST: n(tot.vBCST), vST: n(tot.vST), vProd: n(tot.vProd), vFrete: n(tot.vFrete), vSeg: n(tot.vSeg), vDesc: n(tot.vDesc),
      vOutro: n(tot.vOutro), vIPI: n(tot.vIPI), vNF: n(tot.vNF), vPIS: n(tot.vPIS), vCOFINS: n(tot.vCOFINS), vTotTrib: n(tot.vTotTrib), vII: n(tot.vII) },
    transp: { modFrete: String(tr.modFrete ?? '9'), nome: str(ta.xNome), doc: str(ta.CNPJ ?? ta.CPF), ie: str(ta.IE), endereco: str(ta.xEnder), municipio: str(ta.xMun), uf: str(ta.UF),
      placa: str(tr.veicTransp?.placa), placaUf: str(tr.veicTransp?.UF), antt: str(tr.veicTransp?.RNTC),
      volumes: vol ? { qtd: str(vol.qVol), especie: str(vol.esp), marca: str(vol.marca), numeracao: str(vol.nVol), pesoB: str(vol.pesoB), pesoL: str(vol.pesoL) } : null },
    itens: arr(inf.det as X | X[] | undefined).map((d) => {
      const pr = d.prod ?? {}; const imp = d.imposto ?? {};
      const icms = (Object.values(imp.ICMS ?? {})[0] ?? {}) as X;
      const ipi = (imp.IPI?.IPITrib ?? {}) as X;
      const ean = str(pr.cEAN);
      return {
        codigo: String(pr.cProd ?? ''), ean: ean && ean !== 'SEM GTIN' ? ean : null, descricao: String(pr.xProd ?? ''), ncm: String(pr.NCM ?? ''),
        cst: `${icms.orig ?? ''}${icms.CSOSN ?? icms.CST ?? ''}`, cfop: String(pr.CFOP ?? ''), un: String(pr.uCom ?? ''),
        qtd: n(pr.qCom), vUnit: n(pr.vUnCom), vTotal: n(pr.vProd), vDesc: n(pr.vDesc), vBC: n(icms.vBC), vICMS: n(icms.vICMS), vIPI: n(ipi.vIPI), pICMS: n(icms.pICMS), pIPI: n(ipi.pIPI),
      };
    }),
    infCpl: str(inf.infAdic?.infCpl), infFisco: str(inf.infAdic?.infAdFisco),
  };
}
