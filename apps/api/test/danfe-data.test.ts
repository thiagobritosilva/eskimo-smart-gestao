import { describe, expect, it } from 'vitest';
import { parseDanfeXml } from '../src/modules/fiscal/danfe.data.js';

// XML fictício (dados inventados), no formato nfeProc autorizado
const xml = `<?xml version="1.0" encoding="UTF-8"?><nfeProc xmlns="http://www.portalfiscal.inf.br/nfe" versao="4.00"><NFe><infNFe Id="NFe53261211222333000181550010000000071000000075" versao="4.00">
<ide><cUF>53</cUF><natOp>VENDA DE MERCADORIA ADQUIRIDA OU RECEBIDA DE TERCEIROS</natOp><mod>55</mod><serie>1</serie><nNF>7</nNF><dhEmi>2026-12-02T15:13:37-03:00</dhEmi><dhSaiEnt>2026-12-02T15:13:37-03:00</dhSaiEnt><tpNF>1</tpNF><tpAmb>2</tpAmb></ide>
<emit><CNPJ>11222333000181</CNPJ><xNome>EMPRESA FICTICIA LTDA</xNome><xFant>LOJA TESTE</xFant><enderEmit><xLgr>Rua Teste</xLgr><nro>10</nro><xBairro>Centro</xBairro><xMun>Brasilia</xMun><UF>DF</UF><CEP>70000000</CEP><fone>6130000000</fone></enderEmit><IE>0700000000100</IE><CRT>1</CRT></emit>
<dest><CPF>52998224725</CPF><xNome>CLIENTE FICTICIO</xNome><enderDest><xLgr>QR 1</xLgr><nro>2</nro><xCpl>Conj A</xCpl><xBairro>Bairro X</xBairro><xMun>Brasilia</xMun><UF>DF</UF><CEP>72000000</CEP></enderDest></dest>
<det nItem="1"><prod><cProd>000019</cProd><cEAN>7891000100103</cEAN><xProd>PICOLE TESTE LIMAO</xProd><NCM>21050010</NCM><CFOP>5102</CFOP><uCom>UN</uCom><qCom>10.0000</qCom><vUnCom>2.0000000000</vUnCom><vProd>20.00</vProd><vFrete>5.00</vFrete></prod><imposto><ICMS><ICMSSN102><orig>0</orig><CSOSN>102</CSOSN></ICMSSN102></ICMS></imposto></det>
<det nItem="2"><prod><cProd>000020</cProd><cEAN>SEM GTIN</cEAN><xProd>PICOLE TESTE UVA</xProd><NCM>21050010</NCM><CFOP>5102</CFOP><uCom>UN</uCom><qCom>5.0000</qCom><vUnCom>2.0000000000</vUnCom><vProd>10.00</vProd><vDesc>1.00</vDesc></prod><imposto><ICMS><ICMSSN102><orig>0</orig><CSOSN>102</CSOSN></ICMSSN102></ICMS></imposto></det>
<total><ICMSTot><vBC>0.00</vBC><vICMS>0.00</vICMS><vBCST>0.00</vBCST><vST>0.00</vST><vProd>30.00</vProd><vFrete>5.00</vFrete><vSeg>0.00</vSeg><vDesc>1.00</vDesc><vII>0.00</vII><vIPI>0.00</vIPI><vPIS>0.00</vPIS><vCOFINS>0.00</vCOFINS><vOutro>0.00</vOutro><vNF>34.00</vNF><vTotTrib>3.10</vTotTrib></ICMSTot></total>
<transp><modFrete>0</modFrete></transp>
<cobr><fat><nFat>1</nFat><vOrig>34.00</vOrig><vLiq>34.00</vLiq></fat><dup><nDup>001</nDup><dVenc>2026-12-10</dVenc><vDup>14.00</vDup></dup><dup><nDup>002</nDup><dVenc>2027-01-10</dVenc><vDup>20.00</vDup></dup></cobr>
<infAdic><infCpl>DOCUMENTO EMITIDO POR ME OU EPP OPTANTE PELO SIMPLES NACIONAL.</infCpl></infAdic>
</infNFe></NFe><protNFe versao="4.00"><infProt><tpAmb>2</tpAmb><chNFe>53261211222333000181550010000000071000000075</chNFe><dhRecbto>2026-12-02T16:16:04-03:00</dhRecbto><nProt>353260000000001</nProt><cStat>100</cStat></infProt></protNFe></nfeProc>`;

describe('DANFE a partir do XML autorizado', () => {
  it('lê emitente, destinatário, itens, totais, duplicatas e protocolo como estão na nota', () => {
    const d = parseDanfeXml(xml);
    expect(d).toMatchObject({ ambiente: '2', chave: '53261211222333000181550010000000071000000075', numero: '7', serie: '1', protocolo: '353260000000001', crt: '1' });
    expect(d.emit).toMatchObject({ nome: 'EMPRESA FICTICIA LTDA', doc: '11222333000181', ie: '0700000000100', endereco: 'Rua Teste, 10', uf: 'DF' });
    expect(d.dest).toMatchObject({ nome: 'CLIENTE FICTICIO', doc: '52998224725', endereco: 'QR 1, 2, Conj A', bairro: 'Bairro X' });
    expect(d.itens).toHaveLength(2);
    expect(d.itens[0]).toMatchObject({ codigo: '000019', ean: '7891000100103', cst: '0102', cfop: '5102', qtd: '10.0000', vTotal: '20.00' });
    expect(d.itens[1]).toMatchObject({ ean: null, vDesc: '1.00' });
    expect(d.total).toMatchObject({ vProd: '30.00', vFrete: '5.00', vDesc: '1.00', vNF: '34.00', vTotTrib: '3.10' });
    expect(d.dups).toEqual([{ numero: '001', vencimento: '2026-12-10', valor: '14.00' }, { numero: '002', vencimento: '2027-01-10', valor: '20.00' }]);
    expect(d.transp.modFrete).toBe('0');
    expect(d.infCpl).toMatch(/SIMPLES NACIONAL/);
  });
});
