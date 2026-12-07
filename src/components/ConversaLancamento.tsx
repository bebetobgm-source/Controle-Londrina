import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Mic, Send, Undo2, Square, Loader2, Plus, Camera, Image as ImageIcon } from 'lucide-react';
import { Quem } from '../types';
import {
  AppState,
  registrarLancamento,
  registrarRendaExtra,
  excluirLancamento,
  excluirRendaExtra,
  obterRotuloQuem,
  filtrarLancamentosDoMes
} from '../services/storage';
import { calcularStatusRitmo, formatarMoeda } from '../services/engine';
import { auth } from '../services/googleAuth';
import { interpretarLocal, sanitizarItens, isoLocal, ItemInterpretado, ResultadoInterpretacao } from '../services/interpretador';
import { rastrearPrimeiroGasto, rastrearCustom } from '../config/rastreamento';

interface Props {
  appState: AppState;
  setAppState: React.Dispatch<React.SetStateAction<AppState>>;
  familyId: string | null;
  modoDemonstracao?: boolean;
  onAcessarPainel: () => void;
}

interface ItemRegistrado {
  tipo: 'gasto' | 'renda';
  id: string;
}

interface Mensagem {
  id: string;
  autor: 'eu' | 'app';
  texto: string;
  hora: string;
  registrados?: ItemRegistrado[];
  desfeito?: boolean;
  sugestoes?: string[];
  perguntaQuemSou?: boolean;
  imagem?: string;
}

const EXEMPLOS = ['mercado 85,90', 'gasolina 150 no pix', 'almoço 42 ontem', 'quanto posso gastar hoje?'];

function horaAgora(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function normalizarRotulo(t: string): string {
  return t.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
}

function nomeExibicao(quem: Quem, config: AppState['config']): string {
  const r = obterRotuloQuem(quem, config);
  return r === 'Ele' || r === 'Ela' ? '' : r;
}

function novoId(): string {
  return `m-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

// Reduz a foto para enviar rápido (lado maior até 1600 px) e gera uma miniatura para a conversa.
function prepararFoto(arquivo: File): Promise<{ base64: string; miniatura: string }> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(arquivo);
    const img = new Image();
    img.onload = () => {
      const desenhar = (maximo: number, qualidade: number) => {
        const escala = Math.min(1, maximo / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = Math.round(img.width * escala);
        c.height = Math.round(img.height * escala);
        const ctx = c.getContext('2d');
        if (!ctx) throw new Error('canvas');
        ctx.drawImage(img, 0, 0, c.width, c.height);
        return c.toDataURL('image/jpeg', qualidade);
      };
      try {
        const grande = desenhar(1600, 0.82);
        const mini = desenhar(220, 0.6);
        URL.revokeObjectURL(url);
        resolve({ base64: grande.split(',')[1] || '', miniatura: mini });
      } catch (e) {
        URL.revokeObjectURL(url);
        reject(e);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('imagem'));
    };
    img.src = url;
  });
}

function blobParaBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onloadend = () => resolve(String(r.result || '').split(',')[1] || '');
    r.onerror = reject;
    r.readAsDataURL(blob);
  });
}

export const ConversaLancamento: React.FC<Props> = ({ appState, setAppState, familyId, modoDemonstracao, onAcessarPainel }) => {
  const chaveConversa = `cna_conversa_${familyId || 'demo'}`;
  const chaveEuSou = `cna_eu_sou_${familyId || 'demo'}`;
  const nomeEle = (appState.config.nome_parceiro_1?.trim() || '').replace(/^Ele$/i, '');
  const nomeEla = (appState.config.nome_parceiro_2?.trim() || '').replace(/^Ela$/i, '');
  const temDoisNomes = !!nomeEle && !!nomeEla;

  const [euSou, setEuSou] = useState<Quem | null>(() => {
    try {
      const v = localStorage.getItem(chaveEuSou);
      if (v === 'Ele' || v === 'Ela') return v;
    } catch {
      /* sem localStorage */
    }
    return temDoisNomes && !modoDemonstracao ? null : 'Ele';
  });

  const boasVindas = (): Mensagem[] => {
    const primeiroNome = euSou && !modoDemonstracao ? (euSou === 'Ela' ? nomeEla : nomeEle).split(' ')[0] : '';
    const base: Mensagem = {
      id: novoId(),
      autor: 'app',
      hora: horaAgora(),
      texto: `Oi${primeiroNome ? `, ${primeiroNome}` : ''}! Me conta o gasto do jeito que você falaria, que eu anoto pra vocês dois.\n\nPode digitar, tocar no 🎤 e falar, ou tocar no ＋ e mandar a foto do cupom fiscal.`,
      sugestoes: EXEMPLOS
    };
    if (temDoisNomes && !euSou && !modoDemonstracao) {
      return [
        base,
        { id: novoId(), autor: 'app', hora: horaAgora(), texto: 'Antes, uma pergunta rápida: quem está usando este celular?', perguntaQuemSou: true }
      ];
    }
    return [base];
  };

  const [mensagens, setMensagens] = useState<Mensagem[]>(() => {
    try {
      const salvo = localStorage.getItem(chaveConversa);
      if (salvo) {
        const lista = JSON.parse(salvo);
        if (Array.isArray(lista) && lista.length > 0) return lista;
      }
    } catch {
      /* ignora */
    }
    return boasVindas();
  });
  const [texto, setTexto] = useState('');
  const [processando, setProcessando] = useState(false);
  const [gravando, setGravando] = useState<'nao' | 'fala' | 'audio'>('nao');
  const fimRef = useRef<HTMLDivElement>(null);
  const reconhecimentoRef = useRef<any>(null);
  const gravadorRef = useRef<MediaRecorder | null>(null);
  const pedacosRef = useRef<Blob[]>([]);
  const fotoRef = useRef<HTMLInputElement>(null);
  const cameraRef = useRef<HTMLInputElement>(null);
  const [menuFoto, setMenuFoto] = useState(false);
  const estadoRef = useRef(appState);
  estadoRef.current = appState;

  useEffect(() => {
    try {
      localStorage.setItem(chaveConversa, JSON.stringify(mensagens.slice(-40)));
    } catch {
      /* ignora */
    }
    fimRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [mensagens, chaveConversa]);

  const temReconhecimentoDeFala = useMemo(
    () => typeof window !== 'undefined' && !!((window as any).SpeechRecognition || (window as any).webkitSpeechRecognition),
    []
  );
  const temGravador = typeof window !== 'undefined' && typeof (window as any).MediaRecorder !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;
  const podeUsarMic = temReconhecimentoDeFala || (temGravador && !modoDemonstracao);

  const adicionar = (m: Omit<Mensagem, 'id' | 'hora'>) =>
    setMensagens(prev => [...prev, { ...m, id: novoId(), hora: horaAgora() }]);

  const escolherQuemSou = (q: Quem) => {
    setEuSou(q);
    try {
      localStorage.setItem(chaveEuSou, q);
    } catch {
      /* ignora */
    }
    setMensagens(prev => prev.map(m => (m.perguntaQuemSou ? { ...m, perguntaQuemSou: false } : m)));
    const nome = nomeExibicao(q, appState.config).split(' ')[0];
    adicionar({ autor: 'app', texto: `Combinado${nome ? `, ${nome}` : ''}! Pode mandar o primeiro gasto.` });
  };

  const resumoDoDia = (estado: AppState): string => {
    const agora = new Date();
    const mesRef = estado.mesAtivo || isoLocal(agora).slice(0, 7);
    const [ano, mes] = mesRef.split('-').map(Number);
    const totalDias = new Date(ano, mes, 0).getDate();
    const dia = estado.diaAtualSimulado || agora.getDate();
    const st = calcularStatusRitmo(filtrarLancamentosDoMes(estado.lancamentos, mesRef), estado.orcamento, dia, totalDias);
    return `Vocês ainda podem gastar ${formatarMoeda(st.disponivel_por_dia)} por dia até o fim do mês (${st.dias_restantes} ${st.dias_restantes === 1 ? 'dia' : 'dias'}).`;
  };

  const registrarItens = (itens: ItemInterpretado[]) => {
    let estado = estadoRef.current;
    const eraPrimeiro = estado.lancamentos.length === 0;
    const registrados: ItemRegistrado[] = [];
    const linhas: string[] = [];
    let alerta = '';
    const quemPadrao: Quem = euSou || 'Ele';

    for (const it of itens) {
      const quem: Quem = it.quem === 'eu' ? quemPadrao : it.quem;
      const nomeQuem = nomeExibicao(quem, estado.config);
      if (it.tipo === 'renda') {
        const r = registrarRendaExtra(
          {
            data: it.data,
            valor: it.valor,
            descricao: it.descricao,
            categoria: it.categoria,
            quem,
            forma_recebimento: it.forma_pagamento,
            observacao: it.observacao ? `via conversa · ${it.observacao}` : 'via conversa'
          },
          estado
        );
        estado = r.estadoAtualizado;
        registrados.push({ tipo: 'renda', id: r.novoId });
        linhas.push(`💰 Entrada · ${it.descricao} — ${formatarMoeda(it.valor)} (${it.forma_pagamento}${nomeQuem ? `, ${nomeQuem}` : ''})`);
      } else {
        const r = registrarLancamento(
          {
            data: it.data,
            valor: it.valor,
            categoria: it.categoria,
            subcategoria: it.subcategoria || 'Geral',
            estabelecimento: it.descricao && it.descricao !== it.categoria ? it.descricao : undefined,
            forma_pagamento: it.forma_pagamento,
            quem,
            essencial: 'S',
            observacao: it.observacao ? `via foto · ${it.observacao}` : 'via conversa'
          },
          estado
        );
        estado = r.estadoAtualizado;
        registrados.push({ tipo: 'gasto', id: r.novoId });
        if (r.alertasDisparados.length > 0) alerta = r.alertasDisparados[0].mensagem;
        const quando = it.data === isoLocal(new Date()) ? '' : `, ${it.data.slice(8, 10)}/${it.data.slice(5, 7)}`;
        const rotulo = it.descricao && normalizarRotulo(it.descricao) !== normalizarRotulo(it.categoria) ? it.descricao : it.subcategoria;
        linhas.push(`✅ ${it.categoria} · ${rotulo} — ${formatarMoeda(it.valor)} (${it.forma_pagamento}${nomeQuem ? `, ${nomeQuem}` : ''}${quando})`);
      }
    }

    setAppState(estado);
    if (eraPrimeiro && registrados.some(r => r.tipo === 'gasto')) rastrearPrimeiroGasto();
    rastrearCustom('LancouPelaConversa', { itens: registrados.length });

    const titulo = registrados.length > 1 ? `Anotei ${registrados.length} itens:` : 'Anotado!';
    let resposta = `${titulo}\n${linhas.join('\n')}`;
    if (registrados.some(r => r.tipo === 'gasto')) resposta += `\n\n${resumoDoDia(estado)}`;
    if (alerta) resposta += `\n\n⚠️ ${alerta}`;
    adicionar({ autor: 'app', texto: resposta, registrados });
  };

  const desfazer = (msgId: string) => {
    const msg = mensagens.find(m => m.id === msgId);
    if (!msg?.registrados || msg.desfeito) return;
    let estado = estadoRef.current;
    for (const r of msg.registrados) {
      if (r.tipo === 'renda') {
        if ((estado.rendasExtras || []).some(x => x.id === r.id)) estado = excluirRendaExtra(r.id, estado);
      } else if (estado.lancamentos.some(x => x.id === r.id)) {
        estado = excluirLancamento(r.id, estado);
      }
    }
    setAppState(estado);
    setMensagens(prev => prev.map(m => (m.id === msgId ? { ...m, desfeito: true } : m)));
    adicionar({ autor: 'app', texto: 'Desfeito. Pode mandar de novo do jeito certo.' });
  };

  const naoEntendi = () =>
    adicionar({
      autor: 'app',
      texto: 'Não consegui entender o valor ou o tipo do gasto. Tente assim:',
      sugestoes: ['mercado 47,90', 'gasolina 150 no pix', 'farmácia 32 crédito']
    });

  const perguntarAoServidor = async (corpo: {
    texto?: string;
    audio?: { mimeType: string; data: string };
    imagem?: { mimeType: string; data: string };
  }): Promise<ResultadoInterpretacao | 'sem_servico' | 'ocupado'> => {
    const usuario = auth.currentUser;
    if (!usuario || modoDemonstracao) return 'sem_servico';
    const subcategorias: Record<string, string[]> = {};
    for (const c of estadoRef.current.categorias) {
      if (c.ativo !== 'S') continue;
      (subcategorias[c.categoria] ||= []).push(c.subcategoria);
    }
    try {
      const token = await usuario.getIdToken();
      const r = await fetch('/api/interpretar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          ...corpo,
          hoje: isoLocal(new Date()),
          nomeEle: nomeEle || 'Ele',
          nomeEla: nomeEla || 'Ela',
          subcategorias
        })
      });
      const dados = await r.json().catch(() => ({}));
      if (dados.erro === 'ocupado' || dados.erro === 'limite') return 'ocupado';
      if (!r.ok || !dados.ok) return 'sem_servico';
      return {
        itens: sanitizarItens(dados.itens, estadoRef.current.categorias),
        pergunta_saldo: !!dados.pergunta_saldo,
        transcricao: dados.transcricao || ''
      };
    } catch {
      return 'sem_servico';
    }
  };

  const tratarResultado = (res: ResultadoInterpretacao) => {
    if (res.pergunta_saldo && res.itens.length === 0) {
      adicionar({ autor: 'app', texto: resumoDoDia(estadoRef.current) });
      return;
    }
    if (res.itens.length === 0) {
      naoEntendi();
      return;
    }
    registrarItens(res.itens);
  };

  const enviarTexto = async (bruto: string) => {
    const msg = bruto.trim();
    if (!msg || processando) return;
    setTexto('');
    adicionar({ autor: 'eu', texto: msg });

    const local = interpretarLocal(msg, { categorias: estadoRef.current.categorias, nomeEle, nomeEla });
    if (local) {
      tratarResultado(local);
      return;
    }
    setProcessando(true);
    const res = await perguntarAoServidor({ texto: msg });
    setProcessando(false);
    if (res === 'ocupado') {
      adicionar({ autor: 'app', texto: 'Estou com muita demanda agora 😅 Tenta mandar de novo em alguns segundos.' });
      return;
    }
    if (res === 'sem_servico') {
      naoEntendi();
      return;
    }
    tratarResultado(res);
  };

  const enviarAudio = async (blob: Blob) => {
    if (blob.size < 1200) return;
    adicionar({ autor: 'eu', texto: '🎤 Áudio' });
    setProcessando(true);
    const data = await blobParaBase64(blob);
    const res = await perguntarAoServidor({ audio: { mimeType: blob.type || 'audio/webm', data } });
    setProcessando(false);
    if (res === 'sem_servico' || res === 'ocupado') {
      adicionar({ autor: 'app', texto: 'Não consegui ouvir esse áudio agora. Pode digitar? Ex.: "mercado 47,90".' });
      return;
    }
    if (res.transcricao) {
      setMensagens(prev => {
        const copia = [...prev];
        for (let i = copia.length - 1; i >= 0; i--) {
          if (copia[i].autor === 'eu' && copia[i].texto === '🎤 Áudio') {
            copia[i] = { ...copia[i], texto: `🎤 "${res.transcricao}"` };
            break;
          }
        }
        return copia;
      });
    }
    tratarResultado(res);
  };

  const enviarFoto = async (arquivo: File | undefined) => {
    if (!arquivo || processando) return;
    if (fotoRef.current) fotoRef.current.value = '';
    if (cameraRef.current) cameraRef.current.value = '';
    let foto: { base64: string; miniatura: string };
    try {
      foto = await prepararFoto(arquivo);
    } catch {
      adicionar({ autor: 'app', texto: 'Não consegui abrir essa imagem. Tente tirar a foto de novo.' });
      return;
    }
    adicionar({ autor: 'eu', texto: '📷 Cupom fiscal', imagem: foto.miniatura });
    if (modoDemonstracao || !auth.currentUser) {
      adicionar({ autor: 'app', texto: 'A leitura do cupom fica disponível depois que vocês criam a conta (7 dias grátis).' });
      return;
    }
    setProcessando(true);
    const res = await perguntarAoServidor({ imagem: { mimeType: 'image/jpeg', data: foto.base64 } });
    setProcessando(false);
    rastrearCustom('EnviouFotoCupom');
    if (res === 'ocupado') {
      adicionar({ autor: 'app', texto: 'Estou com muita demanda agora 😅 Manda a foto de novo em alguns segundos.' });
      return;
    }
    if (res === 'sem_servico' || res.itens.length === 0) {
      adicionar({
        autor: 'app',
        texto: 'Não consegui ler esse comprovante. Tente uma foto mais de perto, com o valor total aparecendo, ou digite: "mercado 75,80 pix".'
      });
      return;
    }
    registrarItens(res.itens);
  };

  const iniciarGravacaoAudio = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const tipos = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg'];
      const mimeType = tipos.find(t => (window as any).MediaRecorder.isTypeSupported?.(t));
      const rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      pedacosRef.current = [];
      rec.ondataavailable = e => e.data.size > 0 && pedacosRef.current.push(e.data);
      rec.onstop = () => {
        stream.getTracks().forEach(t => t.stop());
        setGravando('nao');
        enviarAudio(new Blob(pedacosRef.current, { type: rec.mimeType || mimeType || 'audio/webm' }));
      };
      gravadorRef.current = rec;
      rec.start();
      setGravando('audio');
      setTimeout(() => rec.state === 'recording' && rec.stop(), 30000);
    } catch {
      setGravando('nao');
      adicionar({ autor: 'app', texto: 'Não tenho permissão para usar o microfone. Libere nas configurações do navegador ou digite o gasto.' });
    }
  };

  const tocarMic = () => {
    if (processando) return;
    if (gravando === 'fala') {
      reconhecimentoRef.current?.stop();
      return;
    }
    if (gravando === 'audio') {
      gravadorRef.current?.stop();
      return;
    }
    const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (SR) {
      try {
        const rec = new SR();
        rec.lang = 'pt-BR';
        rec.interimResults = true;
        rec.continuous = false;
        let finalTexto = '';
        rec.onresult = (e: any) => {
          let parcial = '';
          for (let i = 0; i < e.results.length; i++) {
            if (e.results[i].isFinal) finalTexto = e.results[i][0].transcript;
            else parcial += e.results[i][0].transcript;
          }
          setTexto(finalTexto || parcial);
        };
        rec.onerror = (e: any) => {
          setGravando('nao');
          if (e?.error === 'not-allowed' || e?.error === 'service-not-allowed') {
            if (temGravador && !modoDemonstracao) iniciarGravacaoAudio();
            else adicionar({ autor: 'app', texto: 'Não tenho permissão para usar o microfone. Libere nas configurações do navegador ou digite o gasto.' });
          }
        };
        rec.onend = () => {
          setGravando('nao');
          if (finalTexto.trim()) enviarTexto(finalTexto);
        };
        reconhecimentoRef.current = rec;
        rec.start();
        setGravando('fala');
        return;
      } catch {
        /* cai para gravação de áudio */
      }
    }
    if (temGravador && !modoDemonstracao) iniciarGravacaoAudio();
  };

  const mostrarEnviar = texto.trim().length > 0 && gravando === 'nao';

  return (
    <div id="tela-conversa" className="flex flex-col pt-1">
      <div className="flex flex-col gap-2.5">
        {mensagens.map(m => (
          <div key={m.id} className={`flex ${m.autor === 'eu' ? 'justify-end' : 'justify-start'}`}>
            <div
              className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 shadow-md ${
                m.autor === 'eu'
                  ? 'rounded-br-md bg-emerald-700 text-white'
                  : 'rounded-bl-md border border-neutral-800 bg-neutral-900 text-neutral-100'
              } ${m.desfeito ? 'opacity-50' : ''}`}
            >
              {m.imagem && (
                <img src={m.imagem} alt="Foto do cupom" className="mb-1.5 max-h-44 rounded-lg object-cover" />
              )}
              <p className={`whitespace-pre-line text-[15px] leading-snug ${m.desfeito ? 'line-through' : ''}`}>{m.texto}</p>

              {m.sugestoes && (
                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  {m.sugestoes.map(s => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => setTexto(s)}
                      className="rounded-full border border-emerald-600/50 bg-emerald-500/10 px-2.5 py-1 text-xs font-semibold text-emerald-300 active:scale-95"
                    >
                      {s}
                    </button>
                  ))}
                </div>
              )}

              {m.perguntaQuemSou && (
                <div className="mt-2.5 flex gap-2">
                  {(['Ele', 'Ela'] as Quem[]).map(q => (
                    <button
                      key={q}
                      type="button"
                      onClick={() => escolherQuemSou(q)}
                      className="flex-1 rounded-xl border border-emerald-600/60 bg-emerald-500/15 px-3 py-2 text-sm font-bold text-emerald-200 active:scale-95"
                    >
                      Sou {obterRotuloQuem(q, appState.config).split(' ')[0]}
                    </button>
                  ))}
                </div>
              )}

              {m.registrados && !m.desfeito && (
                <div className="mt-2.5 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => desfazer(m.id)}
                    className="flex items-center gap-1 rounded-lg border border-amber-500/50 bg-amber-500/10 px-2.5 py-1 text-xs font-bold text-amber-300 active:scale-95"
                  >
                    <Undo2 className="h-3.5 w-3.5" /> Desfazer
                  </button>
                  <button
                    type="button"
                    onClick={onAcessarPainel}
                    className="rounded-lg border border-neutral-700 px-2.5 py-1 text-xs font-semibold text-neutral-300 active:scale-95"
                  >
                    Ver no painel
                  </button>
                </div>
              )}
              <span className={`mt-1 block text-right text-[10px] ${m.autor === 'eu' ? 'text-emerald-100/70' : 'text-neutral-500'}`}>{m.hora}</span>
            </div>
          </div>
        ))}
        {processando && (
          <div className="flex justify-start">
            <div className="flex items-center gap-2 rounded-2xl rounded-bl-md border border-neutral-800 bg-neutral-900 px-3.5 py-2.5 text-sm text-neutral-400">
              <Loader2 className="h-4 w-4 animate-spin" /> anotando…
            </div>
          </div>
        )}
        <div ref={fimRef} style={{ scrollMarginBottom: '9rem' }} />
      </div>

      {/* Barra de digitação fixa acima da navegação */}
      <div className="fixed bottom-[calc(4rem+env(safe-area-inset-bottom,0px))] left-0 right-0 z-30 border-t border-neutral-800/80 bg-neutral-950/95 px-3 py-2.5 backdrop-blur-md">
        {menuFoto && (
          <div className="mx-auto mb-2 flex max-w-md gap-2">
            <button
              type="button"
              onClick={() => {
                setMenuFoto(false);
                cameraRef.current?.click();
              }}
              className="flex flex-1 items-center justify-center gap-2 rounded-xl border border-emerald-600/60 bg-emerald-500/15 py-3 text-sm font-bold text-emerald-200 active:scale-95"
            >
              <Camera className="h-5 w-5" /> Tirar foto agora
            </button>
            <button
              type="button"
              onClick={() => {
                setMenuFoto(false);
                fotoRef.current?.click();
              }}
              className="flex flex-1 items-center justify-center gap-2 rounded-xl border border-neutral-700 bg-neutral-900 py-3 text-sm font-bold text-neutral-200 active:scale-95"
            >
              <ImageIcon className="h-5 w-5" /> Escolher da galeria
            </button>
          </div>
        )}
        <form
          className="mx-auto flex max-w-md items-center gap-2"
          onSubmit={e => {
            e.preventDefault();
            enviarTexto(texto);
          }}
        >
          <input
            ref={fotoRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={e => enviarFoto(e.target.files?.[0])}
          />
          <input
            ref={cameraRef}
            type="file"
            accept="image/*"
            capture="environment"
            className="hidden"
            onChange={e => enviarFoto(e.target.files?.[0])}
          />
          <button
            type="button"
            aria-label="Mandar foto do cupom"
            onClick={() => setMenuFoto(v => !v)}
            disabled={processando}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-neutral-700 bg-neutral-900 text-emerald-300 active:scale-95 disabled:opacity-40"
          >
            <Plus className="h-5 w-5" />
          </button>
          <input
            id="input-conversa"
            value={texto}
            onChange={e => setTexto(e.target.value)}
            placeholder={gravando !== 'nao' ? 'Ouvindo… fale o gasto' : 'Ex.: mercado 47,90 no débito'}
            enterKeyHint="send"
            autoComplete="off"
            className="min-w-0 flex-1 rounded-full border border-neutral-700 bg-neutral-900 px-4 py-3 text-[15px] text-white placeholder:text-neutral-500 focus:border-emerald-500 focus:outline-none"
          />
          {mostrarEnviar || !podeUsarMic ? (
            <button
              type="submit"
              aria-label="Enviar"
              disabled={!texto.trim() || processando}
              className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-emerald-500 text-neutral-950 shadow-lg shadow-emerald-500/20 active:scale-95 disabled:opacity-40"
            >
              <Send className="h-5 w-5" />
            </button>
          ) : (
            <button
              type="button"
              aria-label={gravando !== 'nao' ? 'Parar' : 'Falar o gasto'}
              onClick={tocarMic}
              className={`flex h-12 w-12 shrink-0 items-center justify-center rounded-full shadow-lg active:scale-95 ${
                gravando !== 'nao' ? 'animate-pulse bg-red-500 text-white shadow-red-500/30' : 'bg-emerald-500 text-neutral-950 shadow-emerald-500/20'
              }`}
            >
              {gravando !== 'nao' ? <Square className="h-5 w-5" /> : <Mic className="h-5 w-5" />}
            </button>
          )}
        </form>
      </div>
    </div>
  );
};
