import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PendingEvent } from 'open-nfse';
import { expect, test } from 'vitest';
import {
  criarContadorEmArquivo,
  criarRegistro,
  criarRetryStoreEmArquivo,
  type NotaRegistrada,
} from '../src/estado.js';

const pasta = () => mkdtempSync(join(tmpdir(), 'estado-'));
const escopo = { emitenteCnpj: '11222333000181', serie: '900' };

test('contador sequencial por escopo e persistente', async () => {
  const p = pasta();
  const c = criarContadorEmArquivo(p);
  expect(await c.next(escopo)).toBe('1');
  expect(await c.next(escopo)).toBe('2');
  expect(await c.next(escopo)).toBe('3');
  expect(await c.next({ ...escopo, serie: '1' })).toBe('1');
  expect(await criarContadorEmArquivo(p).next(escopo)).toBe('4');
});

test('contador não repete sob concorrência', async () => {
  const c = criarContadorEmArquivo(pasta());
  const valores = await Promise.all(Array.from({ length: 10 }, () => c.next(escopo)));
  expect(new Set(valores).size).toBe(10);
});

test('retry store persiste e revive datas', async () => {
  const p = pasta();
  const evento: PendingEvent = {
    kind: 'emission',
    id: 'p1',
    xmlAssinado: '<DPS/>',
    firstAttemptAt: new Date('2026-12-10T10:00:00Z'),
    lastAttemptAt: new Date('2026-12-10T10:01:00Z'),
    lastError: { message: 'timeout', errorName: 'NetworkError', transient: true },
    idDps: 'DPS1',
    emitenteCnpj: '11222333000181',
    serie: '900',
    nDPS: '1',
  };
  await criarRetryStoreEmArquivo(p).save(evento);
  const lidos = await criarRetryStoreEmArquivo(p).list();
  expect(lidos).toHaveLength(1);
  expect(lidos[0]?.firstAttemptAt).toBeInstanceOf(Date);
  expect(lidos[0]?.firstAttemptAt.toISOString()).toBe('2026-12-10T10:00:00.000Z');
  await criarRetryStoreEmArquivo(p).delete('p1');
  expect(await criarRetryStoreEmArquivo(p).list()).toHaveLength(0);
});

test('registro filtra por competência e guarda cursor de NSU', async () => {
  const p = pasta();
  const r = criarRegistro(p);
  const nota = (mes: number, chave: string): NotaRegistrada => ({
    chaveAcesso: chave,
    competencia: { mes, ano: 2026 },
    tomadorCnpj: '99888777000100',
    valor: 5000,
    xmlPath: `/x/${chave}.xml`,
    pdfPath: null,
    origem: 'mcp',
    situacao: 'autorizada',
  });
  await r.adicionar(nota(11, 'A'));
  await r.adicionar(nota(12, 'B'));
  expect((await criarRegistro(p).listar({ mes: 12, ano: 2026 })).map((n) => n.chaveAcesso)).toEqual(
    ['B'],
  );
  expect(await r.ultimoNsu()).toBe(0);
  await r.salvarUltimoNsu(57);
  expect(await criarRegistro(p).ultimoNsu()).toBe(57);
});

test('registro não duplica a mesma chave', async () => {
  const r = criarRegistro(pasta());
  const n: NotaRegistrada = {
    chaveAcesso: 'A',
    competencia: { mes: 12, ano: 2026 },
    tomadorCnpj: '99888777000100',
    valor: 1,
    xmlPath: 'a',
    pdfPath: null,
    origem: 'adn',
    situacao: 'autorizada',
  };
  await r.adicionar(n);
  await r.adicionar(n);
  expect(await r.listar({ mes: 12, ano: 2026 })).toHaveLength(1);
});

test('cursor de versão anterior volta a zero uma vez', async () => {
  const p = mkdtempSync(join(tmpdir(), 'nsu-'));
  writeFileSync(join(p, 'nsu.json'), JSON.stringify({ ultimoNsu: 80, eventos: true }));
  const r = criarRegistro(p);
  expect(await r.ultimoNsu()).toBe(0);
  await r.salvarUltimoNsu(90);
  expect(await r.ultimoNsu()).toBe(90);
});

test('garantirMinimo só sobe o contador', async () => {
  const c = criarContadorEmArquivo(pasta());
  await c.garantirMinimo(escopo, 20);
  await c.garantirMinimo(escopo, 5);
  expect(await c.next(escopo)).toBe('21');
});

test('duas montagens no mesmo arquivo dividem a fila e não perdem nota', async () => {
  const p = pasta();
  const nota = (n: number): NotaRegistrada => ({
    chaveAcesso: String(n),
    competencia: { mes: 12, ano: 2026 },
    tomadorCnpj: null,
    valor: n,
    xmlPath: 'x',
    pdfPath: null,
    origem: 'mcp',
    situacao: 'autorizada',
  });
  await Promise.all([criarRegistro(p).adicionar(nota(1)), criarRegistro(p).adicionar(nota(2))]);
  expect(await criarRegistro(p).todas()).toHaveLength(2);
});
