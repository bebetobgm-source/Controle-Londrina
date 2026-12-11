import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { User } from 'firebase/auth';
import { RefreshCw, Copy, LogIn, Users, AlertTriangle } from 'lucide-react';
import { observeFirebaseAuth, googleSignIn } from '../services/googleAuth';

interface Casal {
  id: string;
  nome: string;
  email: string;
  criadoEm: string | null;
  membros: number;
  onboarding: boolean;
  mesAtivo: string | null;
  lancamentos: number;
  ultimoLancamento: string | null;
  viaConversa: number;
  viaFoto: number;
  assinatura: { status: string; plano: string | null; trialEndsAt: string | null; currentPeriodEnd: string | null };
}

interface Dados {
  ok: boolean;
  geradoEm: string;
  resumo: Record<string, number>;
  casais: Casal[];
}

const EMAILS_DONO = ['bebeto.bgm@gmail.com'];

function dataBr(iso: string | null, comHora = false): string {
  if (!iso) return '—';
  const d = new Date(iso.length === 10 ? `${iso}T12:00:00` : iso);
  if (isNaN(d.getTime())) return iso;
  return d.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    ...(comHora ? { hour: '2-digit', minute: '2-digit' } : {})
  });
}

function diasAte(iso: string | null): number | null {
  if (!iso) return null;
  return Math.ceil((Date.parse(iso) - Date.now()) / 86400000);
}

function situacao(c: Casal): { rotulo: string; cor: string } {
  const s = c.assinatura.status;
  if (s === 'active') return { rotulo: `Pagante (${c.assinatura.plano || '—'})`, cor: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40' };
  if (s === 'late') return { rotulo: 'Pagamento atrasado', cor: 'bg-amber-500/20 text-amber-300 border-amber-500/40' };
  if (s === 'canceled' || s === 'refunded') return { rotulo: s === 'canceled' ? 'Cancelou' : 'Reembolsado', cor: 'bg-red-500/15 text-red-300 border-red-500/40' };
  if (s === 'trial') {
    const d = diasAte(c.assinatura.trialEndsAt);
    if (d !== null && d <= 0) return { rotulo: 'Teste vencido', cor: 'bg-red-500/15 text-red-300 border-red-500/40' };
    return { rotulo: `Teste · ${d ?? '?'} ${d === 1 ? 'dia' : 'dias'}`, cor: 'bg-sky-500/15 text-sky-300 border-sky-500/40' };
  }
  return { rotulo: 'Sem assinatura', cor: 'bg-neutral-700/40 text-neutral-300 border-neutral-600' };
}

function alertas(c: Casal): string[] {
  const out: string[] = [];
  const d = diasAte(c.assinatura.trialEndsAt);
  if (c.assinatura.status === 'trial' && d !== null && d > 0 && d <= 2) out.push(`Teste acaba em ${d} ${d === 1 ? 'dia' : 'dias'}`);
  if (c.lancamentos === 0) out.push('Cadastrou e não lançou nada');
  if (c.membros < 2) out.push('Par ainda não entrou');
  if (c.lancamentos > 0 && c.ultimoLancamento) {
    const parado = -Math.floor((Date.parse(`${c.ultimoLancamento}T12:00:00`) - Date.now()) / 86400000);
    if (parado >= 4) out.push(`Sem lançar há ${parado} dias`);
  }
  return out;
}

export const PainelAdmin: React.FC<{ previa?: { dados: Dados; email: string } }> = ({ previa }) => {
  const [usuario, setUsuario] = useState<User | null | undefined>(previa ? ({ email: previa.email } as User) : undefined);
  const [dados, setDados] = useState<Dados | null>(previa ? previa.dados : null);
  const [erro, setErro] = useState('');
  const [carregando, setCarregando] = useState(false);
  const [copiado, setCopiado] = useState('');
  const [ocultarMeus, setOcultarMeus] = useState(true);

  useEffect(() => {
    document.title = 'Painel do Dono · Casal no Azul';
    const meta = document.createElement('meta');
    meta.name = 'robots';
    meta.content = 'noindex,nofollow';
    document.head.appendChild(meta);
    if (previa) return;
    return observeFirebaseAuth(u => setUsuario(u));
  }, []);

  const carregar = useCallback(
    async (forcar = false) => {
      if (!usuario) return;
      setCarregando(true);
      setErro('');
      try {
        const token = await usuario.getIdToken();
        const r = await fetch(`/api/admin/resumo${forcar ? '?atualizar=1' : ''}`, { headers: { Authorization: `Bearer ${token}` } });
        const j = await r.json().catch(() => ({}));
        if (r.status === 403) setErro('Esta conta não tem acesso ao Painel do Dono.');
        else if (!r.ok || !j.ok) setErro('Não consegui carregar os dados agora. Tente atualizar em instantes.');
        else setDados(j);
      } catch {
        setErro('Sem conexão com o servidor.');
      } finally {
        setCarregando(false);
      }
    },
    [usuario]
  );

  useEffect(() => {
    if (usuario && !previa) carregar();
  }, [usuario, carregar, previa]);

  const casais = useMemo(() => {
    const lista = dados?.casais || [];
    return ocultarMeus ? lista.filter(c => !EMAILS_DONO.includes(c.email.toLowerCase())) : lista;
  }, [dados, ocultarMeus]);

  const copiar = async (email: string) => {
    try {
      await navigator.clipboard.writeText(email);
      setCopiado(email);
      setTimeout(() => setCopiado(''), 1500);
    } catch {
      /* ignora */
    }
  };

  const fundo = 'min-h-screen bg-neutral-950 text-neutral-100';

  if (usuario === undefined) {
    return <div className={`${fundo} flex items-center justify-center text-neutral-400`}>Carregando…</div>;
  }

  if (!usuario) {
    return (
      <div className={`${fundo} flex flex-col items-center justify-center gap-4 p-6 text-center`}>
        <h1 className="text-2xl font-extrabold">Painel do Dono</h1>
        <p className="max-w-sm text-sm text-neutral-400">Área restrita. Entre com a conta Google autorizada.</p>
        <button
          type="button"
          onClick={() => googleSignIn().catch(e => setErro(e.message))}
          className="flex items-center gap-2 rounded-xl bg-emerald-500 px-5 py-3 font-bold text-neutral-950"
        >
          <LogIn className="h-5 w-5" /> Entrar com Google
        </button>
        {erro && <p className="text-sm text-red-300">{erro}</p>}
      </div>
    );
  }

  const agoraMs = Date.now();
  const emTeste = (c: Casal) => c.assinatura.status === 'trial' && !!c.assinatura.trialEndsAt;
  const r = dados
    ? {
        total: casais.length,
        novos7dias: casais.filter(c => c.criadoEm && Date.parse(c.criadoEm) >= agoraMs - 7 * 86400000).length,
        emTeste: casais.filter(c => emTeste(c) && Date.parse(c.assinatura.trialEndsAt as string) > agoraMs).length,
        pagantes: casais.filter(c => c.assinatura.status === 'active').length,
        testeVencido: casais.filter(c => emTeste(c) && Date.parse(c.assinatura.trialEndsAt as string) <= agoraMs).length,
        ativados: casais.filter(c => c.lancamentos > 0).length,
        comPar: casais.filter(c => c.membros >= 2).length
      }
    : undefined;
  const cards: Array<[string, number | undefined, string]> = [
    ['Casais', r?.total, 'text-white'],
    ['Novos (7 dias)', r?.novos7dias, 'text-emerald-300'],
    ['Em teste', r?.emTeste, 'text-sky-300'],
    ['Pagantes', r?.pagantes, 'text-emerald-400'],
    ['Teste vencido', r?.testeVencido, 'text-red-300'],
    ['Já lançaram', r?.ativados, 'text-amber-200'],
    ['Com o par', r?.comPar, 'text-violet-300']
  ];

  return (
    <div className={fundo}>
      <div className="mx-auto max-w-5xl px-4 py-6">
        <header className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-extrabold">Painel do Dono</h1>
            <p className="text-xs text-neutral-500">
              {usuario.email} · atualizado {dados ? dataBr(dados.geradoEm, true) : '—'}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <label className="flex items-center gap-1.5 text-xs text-neutral-400">
              <input type="checkbox" checked={ocultarMeus} onChange={e => setOcultarMeus(e.target.checked)} />
              Ocultar minhas contas
            </label>
            <button
              type="button"
              onClick={() => carregar(true)}
              disabled={carregando}
              className="flex items-center gap-1.5 rounded-lg border border-neutral-700 px-3 py-2 text-sm font-semibold disabled:opacity-50"
            >
              <RefreshCw className={`h-4 w-4 ${carregando ? 'animate-spin' : ''}`} /> Atualizar
            </button>
          </div>
        </header>

        {erro && <div className="mb-4 rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-200">{erro}</div>}

        <section className="mb-6 grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
          {cards.map(([rotulo, valor, cor]) => (
            <div key={rotulo} className="rounded-xl border border-neutral-800 bg-neutral-900 p-3">
              <div className={`text-2xl font-extrabold ${cor}`}>{valor ?? '—'}</div>
              <div className="text-[11px] font-semibold uppercase tracking-wide text-neutral-500">{rotulo}</div>
            </div>
          ))}
        </section>

        <section className="flex flex-col gap-3">
          {casais.length === 0 && !carregando && <p className="text-sm text-neutral-500">Nenhum casal ainda.</p>}
          {casais.map(c => {
            const st = situacao(c);
            const avisos = alertas(c);
            return (
              <article key={c.id} className="rounded-2xl border border-neutral-800 bg-neutral-900 p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <h2 className="truncate text-lg font-bold">{c.nome}</h2>
                    <div className="flex flex-wrap items-center gap-2 text-sm text-neutral-400">
                      <span className="truncate">{c.email || 'sem e-mail'}</span>
                      {c.email && (
                        <button
                          type="button"
                          onClick={() => copiar(c.email)}
                          className="flex items-center gap-1 rounded-md border border-neutral-700 px-2 py-0.5 text-xs text-neutral-300"
                        >
                          <Copy className="h-3 w-3" /> {copiado === c.email ? 'Copiado!' : 'Copiar e-mail'}
                        </button>
                      )}
                    </div>
                  </div>
                  <span className={`rounded-full border px-2.5 py-1 text-xs font-bold ${st.cor}`}>{st.rotulo}</span>
                </div>

                <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1.5 text-sm sm:grid-cols-4">
                  <div>
                    <dt className="text-[11px] uppercase text-neutral-500">Cadastro</dt>
                    <dd>{dataBr(c.criadoEm, true)}</dd>
                  </div>
                  <div>
                    <dt className="text-[11px] uppercase text-neutral-500">Membros</dt>
                    <dd className="flex items-center gap-1">
                      <Users className="h-3.5 w-3.5 text-neutral-500" /> {c.membros} de 2
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] uppercase text-neutral-500">Lançamentos</dt>
                    <dd>
                      {c.lancamentos}
                      {c.lancamentos > 0 && (
                        <span className="text-neutral-500">
                          {' '}
                          · 💬 {c.viaConversa} · 📷 {c.viaFoto}
                        </span>
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] uppercase text-neutral-500">Último lançamento</dt>
                    <dd>{dataBr(c.ultimoLancamento)}</dd>
                  </div>
                </dl>

                {avisos.length > 0 && (
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {avisos.map(a => (
                      <span key={a} className="flex items-center gap-1 rounded-full bg-amber-500/10 px-2.5 py-1 text-xs font-semibold text-amber-300">
                        <AlertTriangle className="h-3 w-3" /> {a}
                      </span>
                    ))}
                  </div>
                )}
              </article>
            );
          })}
        </section>
      </div>
    </div>
  );
};
