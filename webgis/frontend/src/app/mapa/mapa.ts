import { AfterViewInit, Component, ElementRef, HostListener, OnDestroy, ViewChild, signal } from '@angular/core';
import OlMap from 'ol/Map';
import View from 'ol/View';
import Feature from 'ol/Feature';
import type { FeatureLike } from 'ol/Feature';
import type Geometry from 'ol/geom/Geometry';
import TileLayer from 'ol/layer/Tile';
import TileJSON from 'ol/source/TileJSON';
import VectorLayer from 'ol/layer/Vector';
import VectorSource from 'ol/source/Vector';
import GeoJSON from 'ol/format/GeoJSON';
import { fromLonLat } from 'ol/proj';
import { Circle as CircleStyle, Fill, Stroke, Style, Text } from 'ol/style';
import Draw from 'ol/interaction/Draw';
import Snap from 'ol/interaction/Snap';
import type { SnapEvent } from 'ol/events/SnapEvent';
import Select from 'ol/interaction/Select';
import Modify from 'ol/interaction/Modify';
import DoubleClickZoom from 'ol/interaction/DoubleClickZoom';
import { getArea } from 'ol/sphere';
import { LineString, MultiPolygon, Point, Polygon } from 'ol/geom';
import type { EventsKey } from 'ol/events';
import { unByKey } from 'ol/Observable';
import { click } from 'ol/events/condition';
import type { Feature as GjFeature, Geometry as GjGeometry, LineString as GjLineString, Point as GjPoint } from 'geojson';
import { environment } from '../../environments/environment';
import {
  LASCA_M2,
  Poligono,
  aplicarCerca,
  areaHa,
  consertar,
  diferenca,
  dividirPorLinha,
  interseccao,
  partes,
  pontoDentro,
  resolverSobreposicao,
  uniao,
} from './regras';
import { AlfineteApi, ErroApi, LinkApi, PiqueteApi, api, tokenDaUrl } from './api';

// IDs do satélite no MapTiler, do mais novo para o mais antigo; usa o primeiro que existir.
const SATELITE_IDS = ['satellite-v2', 'satellite-v4', 'satellite'];
// Fazenda de teste exportada do Pasto Legal (dev) — ver webgis/scripts/exportar_fazenda.py.
// Só é usada no modo demonstração (sem #t= na URL), como na demo do GitHub Pages.
const FAZENDA_URL = 'fazenda-teste.geojson';

/**
 * Fazenda do modo demonstração: "#fazenda=itapirapua" abre demo-itapirapua.geojson
 * (com sugestões do segmentador; ver webgis/scripts/exportar_sugestoes.py).
 */
function fazendaDemo(): string {
  const nome = new URLSearchParams(window.location.hash.replace(/^#/, '')).get('fazenda');
  return nome && /^[a-z0-9-]{1,40}$/.test(nome) ? nome : 'teste';
}

function fazendaDemoUrl(): string {
  const nome = fazendaDemo();
  return nome === 'teste' ? FAZENDA_URL : `demo-${nome}.geojson`;
}

/** Fazendas que dá para escolher no modo demonstração (menu no topo). */
const FAZENDAS_DEMO = [
  { id: 'teste', nome: 'Fazenda teste · desenhar à mão' },
  { id: 'itapirapua', nome: 'Itapirapuã · sugestões do satélite' },
];
/** Espera depois da última edição antes de salvar (salvar automático). */
const ESPERA_SALVAR_MS = 1000;
/** Quantos passos o "↶ Voltar" guarda. */
const LIMITE_PASSOS = 100;
/** Nome automático que o cadastro por arquivo gera hoje (ex.: "Paddock_3"). */
const NOME_PADRAO_ARQUIVO = /^Paddock_(\d+)$/;

const tilejsonUrl = (id: string) =>
  `https://api.maptiler.com/tiles/${id}/tiles.json?key=${environment.maptilerKey}`;

type TipoAlfinete = 'bebedouro' | 'outro';

// ---------- rótulos e estilos ----------

/** Código do CAR (ex.: "GO-5208707-ABC…"). */
const PADRAO_CAR = /^[A-Z]{2}-\d{7}-[0-9A-F.]+$/i;

/**
 * Nome da fazenda no topo (DDS, seção 5): o nome dado pelo produtor; sem nome,
 * o CAR abreviado (5 primeiros … 5 últimos); sem CAR, "Fazenda A".
 */
function nomeFazenda(f: FeatureLike): string {
  const nome = f.get('name');
  if (nome) return String(nome);
  const id = String(f.get('feature_id') ?? '');
  if (PADRAO_CAR.test(id)) return `${id.slice(0, 5)}…${id.slice(-5)}`;
  return 'Fazenda A';
}

/** Nome exibido: o nome próprio, ou o padrão ("Piquete n" / "Bebedouro"). */
function rotulo(f: FeatureLike): string {
  const nome = f.get('name');
  if (nome) return String(nome);
  if (f.get('feature_type') === 'pin') return f.get('pin_type') === 'outro' ? 'Alfinete' : 'Bebedouro';
  return `Piquete ${f.get('display_number') ?? '?'}`;
}

/** "2,4 ha" da geometria (no mapa, em metros Web Mercator; getArea corrige para a área real). */
function haTexto(f: FeatureLike): string {
  const g = f.getGeometry();
  if (!g || !('getCoordinates' in g)) return '';
  const ha = getArea(g as Geometry) / 10_000;
  return `${ha.toLocaleString('pt-BR', { maximumFractionDigits: ha < 10 ? 1 : 0 })} ha`;
}

/** Ponto do rótulo: dentro da MAIOR parte (um piquete em 2 pedaços mostra o nome uma vez só). */
function pontoRotulo(f: FeatureLike): Geometry | undefined {
  const g = f.getGeometry() as Geometry | undefined;
  if (g instanceof MultiPolygon) {
    const maior = g.getPolygons().sort((a, b) => b.getArea() - a.getArea())[0];
    return maior?.getInteriorPoint();
  }
  if (g instanceof Polygon) return g.getInteriorPoint();
  return g;
}

function texto(f: FeatureLike, tamanho: number, deslocY = 0): Text {
  const comArea = f.get('feature_type') === 'paddock';
  return new Text({
    text: comArea ? `${rotulo(f)}\n${haTexto(f)}` : rotulo(f),
    overflow: true,
    offsetY: deslocY,
    font: `bold ${tamanho}px system-ui, sans-serif`,
    fill: new Fill({ color: '#FFFFFF' }),
    stroke: new Stroke({ color: '#000000', width: 3 }),
  });
}

function estiloAlfinete(f: FeatureLike, selecionado: boolean): Style {
  const cor = selecionado ? '#FF8A00' : f.get('pin_type') === 'outro' ? '#8E44AD' : '#1E88E5';
  return new Style({
    image: new CircleStyle({
      radius: selecionado ? 10 : 8,
      fill: new Fill({ color: cor }),
      stroke: new Stroke({ color: '#FFFFFF', width: 3 }),
    }),
    text: texto(f, 13, -20),
    zIndex: selecionado ? 200 : 50,
  });
}

function estiloFeicao(f: FeatureLike): Style | Style[] {
  const tipo = f.get('feature_type');
  if (tipo === 'rural_property') {
    return new Style({ stroke: new Stroke({ color: '#FFD60A', width: 4 }) }); // cerca
  }
  if (tipo === 'pin') return estiloAlfinete(f, false);
  if (tipo === 'suggestion') return estiloSugestao(f, false);
  return [
    new Style({
      stroke: new Stroke({ color: '#FFFFFF', width: 2 }),
      fill: new Fill({ color: 'rgba(255, 255, 255, 0.15)' }),
      zIndex: 20, // piquete sempre por cima das sugestões (5): dá para tocar nele
    }),
    new Style({ geometry: pontoRotulo, text: texto(f, 14), zIndex: 21 }),
  ];
}

/** Sugestão do segmentador: tracejado azul-claro, com a área. Ainda não é piquete. */
function estiloSugestao(f: FeatureLike, selecionado: boolean): Style {
  const ha = Number(f.get('area_ha'));
  return new Style({
    stroke: new Stroke({ color: selecionado ? '#FF8A00' : '#4FC3F7', width: selecionado ? 4 : 2, lineDash: [8, 6] }),
    fill: new Fill({ color: selecionado ? 'rgba(255, 138, 0, 0.30)' : 'rgba(79, 195, 247, 0.12)' }),
    text: new Text({
      text: Number.isFinite(ha) ? `${ha.toLocaleString('pt-BR', { maximumFractionDigits: 1 })} ha` : '?',
      overflow: true,
      font: `600 ${selecionado ? 15 : 13}px system-ui, sans-serif`,
      fill: new Fill({ color: '#E1F5FE' }),
      stroke: new Stroke({ color: '#000000', width: 3 }),
    }),
    zIndex: selecionado ? 100 : 5,
  });
}

/** Selecionado: laranja, mais forte e por cima dos outros. */
function estiloSelecionado(f: FeatureLike): Style | Style[] {
  if (f.get('feature_type') === 'pin') return estiloAlfinete(f, true);
  if (f.get('feature_type') === 'suggestion') return estiloSugestao(f, true);
  return [
    new Style({
      stroke: new Stroke({ color: '#FF8A00', width: 4 }),
      fill: new Fill({ color: 'rgba(255, 138, 0, 0.35)' }),
      zIndex: 100,
    }),
    new Style({ geometry: pontoRotulo, text: texto(f, 16), zIndex: 101 }),
  ];
}

function lerIma(): boolean {
  try {
    return localStorage.getItem('webgis-ima') !== 'off';
  } catch {
    return true;
  }
}

// ---------- componente ----------

interface InfoSelecionado {
  tipo: 'paddock' | 'pin' | 'suggestion';
  rotulo: string;
  nome: string;
  padrao: string;
  areaHa?: string;
  pinType?: TipoAlfinete;
}

type EstadoSalvar = 'salvo' | 'salvando' | 'pendente' | 'erro' | 'offline';

interface Resumo {
  novos: string[];
  alterados: string[];
  apagados: string[];
  alfinetes: string[];
  geojson: string;
}

@Component({
  selector: 'app-mapa',
  templateUrl: './mapa.html',
  styleUrl: './mapa.scss',
})
export class Mapa implements AfterViewInit, OnDestroy {
  @ViewChild('mapEl', { static: true }) mapEl!: ElementRef<HTMLDivElement>;

  private map?: OlMap;
  /** Cerca, piquetes e alfinetes (os da fazenda e os desenhados). */
  private readonly fonte = new VectorSource();
  /** Converte entre o mapa (EPSG:3857) e o GeoJSON/Turf (EPSG:4326). */
  private readonly fmt = new GeoJSON({ dataProjection: 'EPSG:4326', featureProjection: 'EPSG:3857' });

  private select?: Select;
  private modify?: Modify;
  private snapEdicao?: Snap;
  private draw?: Draw;
  private snapDesenho?: Snap;

  /** Como a fazenda chegou do chat, para montar o resumo do "Terminei". */
  private inicial = new Map<string, { rotulo: string; geom: string }>();

  protected readonly fazenda = signal<{ nome: string; areaHa: string } | null>(null);
  protected readonly aviso = signal<string | null>(null);
  protected readonly nota = signal<string | null>(null);
  protected readonly modo = signal<'parado' | 'piquete' | 'alfinete' | 'juntar'>('parado');
  /** Quantas sugestões do segmentador ainda estão no mapa (nem aceitas nem recusadas). */
  protected readonly nSugestoes = signal(0);
  /** true quando o desenho é uma LINHA de corte (✂ Dividir), não um piquete novo. */
  protected readonly corte = signal(false);
  private alvoCorte?: Feature<Geometry>;
  protected readonly fazendasDemo = FAZENDAS_DEMO;
  protected readonly demoAtual = fazendaDemo();
  /** Primeiro item escolhido no "Juntar com…"; o próximo toque escolhe o vizinho. */
  private juntarA?: Feature<Geometry>;
  protected readonly selecionado = signal<InfoSelecionado | null>(null);
  protected readonly resumo = signal<Resumo | null>(null);
  private notaTimer?: ReturnType<typeof setTimeout>;

  /** Ímã: o traço gruda na cerca e nos piquetes vizinhos. Começa ligado; a escolha fica guardada. */
  protected readonly ima = signal(lerIma());
  /** Onde o último desenho/edição grudou (para o aviso "Grudou no Piquete 2"). */
  private grudouEm = new Set<string>();

  // ---- desenho com mira (celular): a mira fica no meio da tela, o mapa se move por baixo ----
  /** true enquanto desenha um piquete pela mira. */
  protected readonly mira = signal(false);
  /** Quantos cantos já foram marcados. */
  protected readonly nPontos = signal(0);
  /** A mira está em cima de uma cerca ou piquete (o ponto vai grudar). */
  protected readonly miraGruda = signal(false);
  private pontos: number[][] = [];
  private grudouPonto: (string | null)[] = [];
  private fonteMira = new VectorSource();
  private camadaMira?: VectorLayer;
  private ouvinteMira?: EventsKey;

  /** Tela de toque (celular/tablet): desenho "segura e arrasta" e alvos maiores. */
  protected readonly toque = window.matchMedia?.('(pointer: coarse)')?.matches ?? false;

  /** Token do link (#t=...). Sem token = modo demonstração, sem API. */
  private readonly token = tokenDaUrl();
  protected readonly comApi = this.token !== null;
  /** Versão do rascunho no servidor; cada salvamento soma 1. */
  private versao = 0;
  private salvarTimer?: ReturnType<typeof setTimeout>;
  /** true enquanto aplicamos no mapa a geometria corrigida pelo servidor (não dispara novo salvar). */
  private aplicandoServidor = false;
  protected readonly salvar = signal<EstadoSalvar>('salvo');
  /** Mapa só leitura: link terminado, expirado ou substituído. */
  protected readonly somenteLeitura = signal<string | null>(null);
  protected readonly enviado = signal(false);
  /** Tela "Abrindo sua fazenda…" até o mapa chegar (no 4G lento leva alguns segundos). */
  protected readonly carregando = signal(true);
  /** Voltar/Refazer: uma "foto" dos piquetes e alfinetes depois de cada ação terminada. */
  private historico: string[] = [];
  private posicao = 0;
  protected readonly podeVoltar = signal(false);
  protected readonly podeRefazer = signal(false);

  ngAfterViewInit(): void {
    this.map = new OlMap({
      target: this.mapEl.nativeElement,
      layers: [new VectorLayer({ source: this.fonte, style: estiloFeicao, zIndex: 10 })],
      view: new View({ center: fromLonLat([-49.25, -16.68]), zoom: 14 }),
    });
    // Colar outro link na mesma aba só muda o "#": o navegador não recarrega sozinho.
    window.addEventListener('hashchange', () => window.location.reload());
    this.carregarSatelite();
    this.ativarEdicao();
    const carregar = this.token ? this.carregarDaApi(this.token) : this.carregarFazenda();
    carregar.finally(() => {
      this.carregando.set(false);
      this.iniciarHistorico();
    });
  }

  ngOnDestroy(): void {
    clearTimeout(this.notaTimer);
    clearTimeout(this.salvarTimer);
    this.map?.setTarget(undefined);
  }

  // ---------- carregamento ----------

  private async carregarSatelite(): Promise<void> {
    const erros: string[] = [];
    for (const id of SATELITE_IDS) {
      try {
        const resp = await fetch(tilejsonUrl(id));
        if (!resp.ok) {
          erros.push(`${id}: ${resp.status}`);
          continue;
        }
        this.map?.addLayer(
          new TileLayer({ source: new TileJSON({ url: tilejsonUrl(id), crossOrigin: 'anonymous' }), zIndex: 0 }),
        );
        return;
      } catch (e) {
        erros.push(`${id}: ${e}`);
      }
    }
    this.aviso.set(`MapTiler não respondeu (${erros.join(' · ')}). Confira a chave e as origens permitidas.`);
  }

  private async carregarFazenda(): Promise<void> {
    const url = fazendaDemoUrl();
    try {
      const resp = await fetch(url);
      if (!resp.ok) {
        this.aviso.set(`Não achei ${url} (${resp.status}). Rode webgis/scripts/exportar_fazenda.py.`);
        return;
      }
      const features = this.fmt.readFeatures(await resp.json()) as Feature<Geometry>[];
      this.numerarPiquetes(features);
      features.forEach((f, i) => {
        if (f.get('feature_type') !== 'suggestion') f.setId(`chat-${i}`); // sugestões mantêm o id do arquivo
      });
      this.fonte.addFeatures(features);
      this.contarSugestoes();
      if (this.nSugestoes()) {
        this.mostrarNota(`Achamos ${this.nSugestoes()} pastos no satélite. Toque em um para aceitar, ou em “Aceitar” lá em cima.`);
      }
      for (const f of features) {
        if (f.get('feature_type') === 'rural_property' || f.get('feature_type') === 'suggestion') continue;
        this.inicial.set(String(f.getId()), { rotulo: rotulo(f), geom: this.geomTexto(f) });
      }
      const propriedade = features.find((f) => f.get('feature_type') === 'rural_property');
      if (propriedade) {
        const ha = areaHa(this.poly(propriedade));
        this.fazenda.set({
          nome: nomeFazenda(propriedade),
          areaHa: ha.toLocaleString('pt-BR', { maximumFractionDigits: 0 }),
        });
      }
      const extent = this.fonte.getExtent();
      if (extent) this.map?.getView().fit(extent, { padding: [60, 60, 120, 60], maxZoom: 18 });
    } catch (e) {
      this.aviso.set(`Erro ao carregar a fazenda: ${e}`);
    }
  }

  // ---------- API: abrir o link e salvar automático ----------

  private async carregarDaApi(token: string): Promise<void> {
    let link: LinkApi;
    try {
      link = await api.abrir(token);
    } catch (e) {
      this.travar(e instanceof ErroApi ? e.message : String(e));
      return;
    }
    this.versao = link.version;

    const cerca = new Feature<Geometry>(this.lerGeom(link.farm.geometry));
    cerca.setProperties({ feature_type: 'rural_property', feature_id: link.farm.id, name: link.farm.name });
    const features: Feature<Geometry>[] = [cerca];
    for (const p of link.paddocks) {
      const f = new Feature<Geometry>(this.lerGeom(p.geometry));
      f.setProperties({ feature_type: 'paddock', display_number: p.number, name: p.name ?? undefined });
      if (p.id) f.setId(p.id);
      features.push(f);
    }
    for (const a of link.pins) {
      const f = new Feature<Geometry>(this.lerGeom({ type: 'Point', coordinates: [a.lon, a.lat] }));
      f.setProperties({ feature_type: 'pin', pin_type: a.kind, name: a.name ?? undefined });
      if (a.id) f.setId(a.id);
      features.push(f);
    }
    this.fonte.addFeatures(features);
    for (const f of features) {
      if (f.get('feature_type') === 'rural_property' || f.getId() === undefined) continue;
      this.inicial.set(String(f.getId()), { rotulo: rotulo(f), geom: this.geomTexto(f) });
    }
    this.fazenda.set({
      nome: nomeFazenda(cerca),
      areaHa: areaHa(this.poly(cerca)).toLocaleString('pt-BR', { maximumFractionDigits: 0 }),
    });
    const extent = this.fonte.getExtent();
    if (extent) this.map?.getView().fit(extent, { padding: [60, 60, 120, 60], maxZoom: 18 });

    if (link.read_only) {
      this.travar(link.message ?? 'Este mapa está só para leitura.');
      return;
    }
    // A partir daqui, toda mudança no mapa agenda um salvamento.
    this.fonte.on(['addfeature', 'removefeature', 'changefeature'], () => this.agendarSalvar());
    window.addEventListener('offline', () => this.salvar.set('offline'));
    window.addEventListener('online', () => this.agendarSalvar());
  }

  private agendarSalvar(): void {
    if (!this.token || this.aplicandoServidor || this.somenteLeitura()) return;
    this.salvar.set(navigator.onLine ? 'pendente' : 'offline');
    clearTimeout(this.salvarTimer);
    this.salvarTimer = setTimeout(() => this.salvarAgora(), ESPERA_SALVAR_MS);
  }

  /** Piquetes e alfinetes do mapa no formato da API. */
  private conteudo(): { paddocks: PiqueteApi[]; pins: AlfineteApi[] } {
    const paddocks: PiqueteApi[] = [];
    const pins: AlfineteApi[] = [];
    for (const f of this.fonte.getFeatures()) {
      const tipo = f.get('feature_type');
      const id = f.getId() === undefined ? null : String(f.getId());
      const g = f.getGeometry();
      if (!g) continue;
      const geometry = this.fmt.writeGeometryObject(g, { decimals: 7 });
      if (tipo === 'paddock') {
        paddocks.push({ id, number: f.get('display_number'), name: f.get('name') ?? null, geometry });
      } else if (tipo === 'pin' && geometry.type === 'Point') {
        const [lon, lat] = geometry.coordinates;
        pins.push({ id, kind: f.get('pin_type') ?? 'bebedouro', name: f.get('name') ?? null, lon, lat });
      }
    }
    return { paddocks, pins };
  }

  private async salvarAgora(): Promise<boolean> {
    if (!this.token || this.somenteLeitura()) return false;
    if (!navigator.onLine) {
      this.salvar.set('offline');
      return false;
    }
    clearTimeout(this.salvarTimer);
    this.salvar.set('salvando');
    try {
      const r = await api.salvar(this.token, { version: this.versao, ...this.conteudo() });
      this.versao = r.version;
      this.aplicarCorrecoes(r.paddocks);
      this.salvar.set('salvo');
      return true;
    } catch (e) {
      const erro = e instanceof ErroApi ? e : new ErroApi(0, String(e));
      if (erro.status === 409 || erro.status === 410 || erro.status === 404) this.travar(erro.message);
      else {
        this.salvar.set(erro.status === 0 ? 'offline' : 'erro');
        this.mostrarNota(erro.message);
      }
      return false;
    }
  }

  /** O servidor manda: se ele corrigiu um piquete (ex.: cortou na cerca), o mapa redesenha. */
  private aplicarCorrecoes(paddocks: PiqueteApi[]): void {
    const porNumero = new Map(paddocks.map((p) => [p.number, p]));
    this.aplicandoServidor = true;
    try {
      for (const f of this.piquetes()) {
        const p = porNumero.get(f.get('display_number'));
        const g = f.getGeometry();
        if (!p || !g) continue;
        const nova = this.fmt.writeGeometry(this.lerGeom(p.geometry), { decimals: 7 });
        if (nova !== this.fmt.writeGeometry(g, { decimals: 7 })) f.setGeometry(this.lerGeom(p.geometry));
      }
      // A correção do servidor faz parte do passo atual (não vira um passo novo).
      if (this.historico.length) this.historico[this.posicao] = this.foto();
    } finally {
      this.aplicandoServidor = false;
    }
  }

  /** Para tudo e deixa o mapa só para leitura, com a mensagem na tela. */
  private travar(mensagem: string): void {
    clearTimeout(this.salvarTimer);
    this.cancelarDesenho();
    this.limparSelecao();
    this.select?.setActive(false);
    this.modify?.setActive(false);
    this.somenteLeitura.set(mensagem);
  }

  /** Aviso do navegador ao sair com alteração ainda não salva. */
  @HostListener('window:beforeunload', ['$event'])
  protected antesDeSair(evt: BeforeUnloadEvent): void {
    const s = this.salvar();
    if (this.comApi && !this.somenteLeitura() && (s === 'pendente' || s === 'salvando' || s === 'offline' || s === 'erro')) {
      evt.preventDefault();
    }
  }

  /**
   * "Piquete n" por ordem de inserção, contado por fazenda (regra do líder, 06/11).
   * "Paddock_3" (nome automático do cadastro por arquivo) vira número 3; outro nome é nome próprio
   * e é mantido, ganhando o próximo número livre.
   */
  private numerarPiquetes(features: Feature<Geometry>[]): void {
    const semNumero: Feature<Geometry>[] = [];
    for (const f of features) {
      if (f.get('feature_type') !== 'paddock') continue;
      const id = String(f.get('feature_id') ?? '');
      const m = NOME_PADRAO_ARQUIVO.exec(id);
      if (m) {
        f.set('display_number', Number(m[1]));
      } else {
        if (id) f.set('name', id);
        semNumero.push(f);
      }
    }
    let maior = Math.max(0, ...features.map((f) => Number(f.get('display_number')) || 0));
    for (const f of semNumero) f.set('display_number', ++maior);
  }

  /**
   * Próximo número = maior número existente + 1 (decisão de 19/11): buracos não são
   * preenchidos (1,2,3,4 apaga 3 → 5); se apagar o último, ele volta (1,2,3 apaga 3 → 3).
   */
  private proximoNumero(): number {
    const numeros = this.piquetes().map((f) => Number(f.get('display_number')) || 0);
    return Math.max(0, ...numeros) + 1;
  }

  // ---------- conversões ----------

  private poly(f: Feature<Geometry>): Poligono {
    return this.fmt.writeFeatureObject(f) as unknown as Poligono;
  }

  private geom(p: Poligono): Geometry {
    const g = this.fmt.readGeometry(p.geometry);
    if (!g) throw new Error('Geometria inválida');
    return g;
  }

  private lerGeom(g: GjGeometry): Geometry {
    const geo = this.fmt.readGeometry(g);
    if (!geo) throw new Error('Geometria inválida');
    return geo;
  }

  private geomTexto(f: Feature<Geometry>): string {
    const g = f.getGeometry();
    return g ? this.fmt.writeGeometry(g, { decimals: 7 }) : '';
  }

  private cerca(): Poligono | null {
    const f = this.fonte.getFeatures().find((x) => x.get('feature_type') === 'rural_property');
    return f ? this.poly(f) : null;
  }

  private piquetes(exceto?: Feature<Geometry>): Feature<Geometry>[] {
    return this.fonte.getFeatures().filter((f) => f.get('feature_type') === 'paddock' && f !== exceto);
  }

  // ---------- regras (Fase 4) ----------

  private novoPiquete(p: Poligono): Feature<Geometry> {
    const f = new Feature<Geometry>(this.geom(p));
    f.set('feature_type', 'paddock');
    f.set('display_number', this.proximoNumero());
    this.fonte.addFeature(f);
    return f;
  }

  /**
   * Aplica cerca e sobreposição ao piquete `f` (já no mapa).
   * Devolve false se o desenho deve ser recusado.
   */
  private aplicarRegras(f: Feature<Geometry>): boolean {
    const cerca = this.cerca();
    const mensagens: string[] = [];

    if (cerca) {
      const r = aplicarCerca(this.poly(f), cerca);
      if (r.tipo === 'recusado') {
        const pct = Math.round(r.fracaoFora * 100);
        this.mostrarNota(`Desenhe novamente dentro da sua propriedade (${pct}% ficou fora da cerca).`);
        return false;
      }
      if (r.ajustado) {
        const cortou = areaHa(r.geom) < areaHa(consertar(this.poly(f))) - 1e-6;
        f.setGeometry(this.geom(r.geom));
        if (cortou) mensagens.push('Uma parte passou da cerca e voltou para o limite.');
      }
    }

    // Sobreposição (regras.resolverSobreposicao): o que já existia manda; o desenho novo
    // fica com o que sobra. Desenho inteiro dentro de um piquete = dividir esse piquete.
    let atual: Poligono | null = this.poly(f);
    const encostou: string[] = [];
    let dividiu = false;
    for (const vizinho of this.piquetes(f)) {
      if (!atual) break;
      const r = resolverSobreposicao(atual, this.poly(vizinho));
      if (r.tipo === 'nada') continue;
      vizinho.setGeometry(this.geom(r.vizinho));
      r.novos.forEach((p) => this.novoPiquete(p));
      if (r.tipo === 'antigo') encostou.push(rotulo(vizinho));
      else dividiu = true;
      atual = r.novo;
    }

    if (!atual) {
      this.fonte.removeFeature(f); // o desenho virou só partes em comum
    } else if (encostou.length || dividiu) {
      if (areaHa(atual) * 10_000 < LASCA_M2) {
        this.fonte.removeFeature(f); // só sobrou uma lasca: não vira piquete
        this.mostrarNota(`Esse espaço já é do ${encostou.join(', ')}.`);
        return true;
      }
      // Pedaços soltos grandes viram piquetes; lascas ficam junto do desenho.
      const [maior, ...extras] = partes(atual);
      let g = maior;
      for (const p of extras) {
        if (areaHa(p) * 10_000 < LASCA_M2) g = uniao(g, p);
        else this.novoPiquete(p);
      }
      f.setGeometry(this.geom(g));
    }
    if (encostou.length) mensagens.push(`A parte por cima do ${encostou.join(', ')} continuou dele.`);
    if (dividiu) mensagens.push('Desenho dentro de um piquete: ele foi dividido.');
    if (mensagens.length) this.mostrarNota(mensagens.join(' '));
    return true;
  }

  // ---------- seleção e edição (Fase 5) ----------

  private ativarEdicao(): void {
    if (!this.map) return;
    this.select = new Select({
      condition: click,
      style: estiloSelecionado,
      filter: (f) => ['paddock', 'pin', 'suggestion'].includes(f.get('feature_type')),
      hitTolerance: this.toque ? 14 : 5,
    });
    this.select.on('select', () => {
      const f = this.selecionadoAtual();
      if (this.modo() === 'juntar' && f) {
        this.juntarCom(f);
        return;
      }
      this.atualizarCartao();
    });

    // Editar: arrastar vértices do piquete (ou mover o alfinete) selecionado.
    this.modify = new Modify({ features: this.select.getFeatures(), pixelTolerance: this.toque ? 22 : 10 });
    const originais = new Map<Feature<Geometry>, Geometry>();
    this.modify.on('modifystart', (e) => {
      this.grudouEm.clear();
      e.features.forEach((f) => {
        const g = (f as Feature<Geometry>).getGeometry();
        if (g) originais.set(f as Feature<Geometry>, g.clone());
      });
    });
    this.modify.on('modifyend', (e) => {
      e.features.forEach((x) => {
        const f = x as Feature<Geometry>;
        const ok = f.get('feature_type') === 'pin' ? this.alfineteDentro(f) : this.aplicarRegras(f);
        const original = originais.get(f);
        if (!ok && original) f.setGeometry(original);
        if (ok) this.recortarSugestoes(f);
      });
      originais.clear();
      this.avisarGrudou();
      this.atualizarCartao();
      this.registrarPasso();
    });

    // O Snap precisa vir DEPOIS do Modify/Draw.
    this.snapEdicao = this.novoSnap();
    this.snapEdicao.setActive(this.ima());
    this.map.addInteraction(this.select);
    this.map.addInteraction(this.modify);
    this.map.addInteraction(this.snapEdicao);

    this.map.on('pointermove', (evt) => {
      if (this.modo() !== 'parado' || !this.map) return;
      const sobre = this.map.forEachFeatureAtPixel(
        evt.pixel,
        (f) => (['paddock', 'pin', 'suggestion'].includes(f.get('feature_type')) ? true : undefined),
        { hitTolerance: 5 },
      );
      const alvo = this.map.getTargetElement();
      if (alvo) alvo.style.cursor = sobre ? 'pointer' : '';
    });
  }

  private selecionadoAtual(): Feature<Geometry> | undefined {
    return this.select?.getFeatures().item(0) as Feature<Geometry> | undefined;
  }

  private atualizarCartao(): void {
    const f = this.selecionadoAtual();
    // Sugestão não se edita ponto a ponto: primeiro aceita, depois ajusta.
    this.modify?.setActive(!!f && f.get('feature_type') !== 'suggestion' && this.modo() === 'parado');
    if (!f || !this.fonte.hasFeature(f)) {
      this.selecionado.set(null);
      return;
    }
    if (f.get('feature_type') === 'suggestion') {
      this.selecionado.set({
        tipo: 'suggestion',
        rotulo: 'Pasto achado no satélite',
        nome: '',
        padrao: '',
        areaHa: areaHa(this.poly(f)).toLocaleString('pt-BR', { maximumFractionDigits: 2 }),
      });
      return;
    }
    if (f.get('feature_type') === 'pin') {
      this.selecionado.set({
        tipo: 'pin',
        rotulo: rotulo(f),
        nome: f.get('name') ?? '',
        padrao: f.get('pin_type') === 'outro' ? 'Alfinete' : 'Bebedouro',
        pinType: f.get('pin_type') ?? 'bebedouro',
      });
      return;
    }
    const ha = areaHa(this.poly(f));
    this.selecionado.set({
      tipo: 'paddock',
      rotulo: rotulo(f),
      nome: f.get('name') ?? '',
      padrao: `Piquete ${f.get('display_number')}`,
      areaHa: ha.toLocaleString('pt-BR', { maximumFractionDigits: 2 }),
    });
  }

  protected limparSelecao(): void {
    this.select?.getFeatures().clear();
    this.selecionado.set(null);
  }

  protected renomear(valor: string): void {
    const f = this.selecionadoAtual();
    if (!f) return;
    f.set('name', valor.trim() || undefined); // vazio volta para o nome padrão
    this.atualizarCartao();
    this.agendarSalvar();
    this.registrarPasso();
  }

  protected mudarTipoAlfinete(valor: string): void {
    const f = this.selecionadoAtual();
    if (!f) return;
    f.set('pin_type', valor === 'outro' ? 'outro' : 'bebedouro');
    this.atualizarCartao();
    this.agendarSalvar();
    this.registrarPasso();
  }

  protected apagarSelecionado(): void {
    const f = this.selecionadoAtual();
    if (!f) return;
    this.limparSelecao();
    this.fonte.removeFeature(f); // o número não é reaproveitado
    this.mostrarNota(`${rotulo(f)} apagado.`);
    this.registrarPasso();
  }

  /** Troca a fazenda do modo demonstração (o "#" muda e o mapa recarrega). */
  protected trocarDemo(id: string): void {
    window.location.hash = id === 'teste' ? '' : `fazenda=${id}`; // "hashchange" recarrega
  }

  // ---------- sugestões do segmentador ("tocar para aceitar") ----------

  /**
   * O piquete "manda" nas sugestões: tira dele a parte que está em cima de uma sugestão.
   * O que sobra da sugestão continua sugestão (se sobrar em 2 pedaços, vira 2 sugestões).
   */
  private recortarSugestoes(piquete: Feature<Geometry>): void {
    if (piquete.get('feature_type') !== 'paddock' || !this.fonte.hasFeature(piquete)) return;
    const p = this.poly(piquete);
    for (const s of this.sugestoes()) {
      const sp = this.poly(s);
      if (!interseccao(sp, p)) continue;
      const resto = diferenca(sp, p);
      const pedacos = resto ? partes(resto).filter((x) => areaHa(x) * 10_000 >= LASCA_M2) : [];
      if (!pedacos.length) {
        this.fonte.removeFeature(s);
        continue;
      }
      pedacos.forEach((pedaco, i) => {
        const alvo = i === 0 ? s : new Feature<Geometry>({ feature_type: 'suggestion', engine: s.get('engine') });
        if (i > 0) {
          alvo.setId(`${s.getId()}-${i}`);
          this.fonte.addFeature(alvo);
        }
        alvo.setGeometry(this.geom(pedaco));
        alvo.set('area_ha', Number(areaHa(pedaco).toFixed(2)));
      });
    }
    this.contarSugestoes();
  }

  private sugestoes(): Feature<Geometry>[] {
    return this.fonte.getFeatures().filter((f) => f.get('feature_type') === 'suggestion');
  }

  private contarSugestoes(): void {
    this.nSugestoes.set(this.sugestoes().length);
  }

  /** Sugestão vira piquete de verdade ("Piquete n"), passando pelas mesmas regras do desenho. */
  private aceitar(f: Feature<Geometry>): boolean {
    f.setProperties({ feature_type: 'paddock', display_number: this.proximoNumero() });
    f.unset('area_ha');
    f.unset('is_pasture');
    f.unset('engine');
    f.setId(undefined); // piquete novo: o id vem do servidor
    if (!this.aplicarRegras(f)) {
      if (this.fonte.hasFeature(f)) this.fonte.removeFeature(f);
      return false;
    }
    this.recortarSugestoes(f);
    return true;
  }

  protected aceitarSelecionada(): void {
    const f = this.selecionadoAtual();
    if (!f || f.get('feature_type') !== 'suggestion') return;
    this.limparSelecao();
    if (this.aceitar(f)) {
      if (!this.nota()) this.mostrarNota(`Virou o ${rotulo(f)}.`);
      if (this.fonte.hasFeature(f)) this.selecionar(f);
    }
    this.contarSugestoes();
    this.registrarPasso();
  }

  /** Aceita todas, de norte a sul e de oeste a leste, para a numeração ficar em ordem no mapa. */
  protected aceitarTodas(): void {
    if (this.modo() !== 'parado') return;
    this.limparSelecao();
    const ordem = this.sugestoes()
      .map((f) => ({ f, c: f.getGeometry()?.getExtent() ?? [0, 0, 0, 0] }))
      .sort((a, b) => b.c[3] - a.c[3] || a.c[0] - b.c[0])
      .map((x) => x.f);
    let ok = 0;
    for (const f of ordem) if (this.aceitar(f)) ok++;
    this.contarSugestoes();
    this.mostrarNota(`${ok} piquetes criados. Toque em um para ajustar, juntar ou renomear.`);
    this.registrarPasso();
  }

  protected recusarSelecionada(): void {
    const f = this.selecionadoAtual();
    if (!f || f.get('feature_type') !== 'suggestion') return;
    this.limparSelecao();
    this.fonte.removeFeature(f);
    this.contarSugestoes();
    this.mostrarNota('Sugestão descartada.');
    this.registrarPasso();
  }

  /** "Juntar com…": o próximo toque escolhe o vizinho. */
  protected iniciarJuntar(): void {
    const f = this.selecionadoAtual();
    if (!f || f.get('feature_type') === 'pin') return;
    this.juntarA = f;
    this.modify?.setActive(false);
    this.modo.set('juntar');
    this.selecionado.set(null);
  }

  protected cancelarJuntar(): void {
    this.juntarA = undefined;
    if (this.modo() === 'juntar') this.modo.set('parado');
    this.limparSelecao();
  }

  /**
   * Junta A e B num só. Se um deles já é piquete, o resultado é esse piquete (o de menor
   * número); duas sugestões continuam sugestão. Só junta vizinhos (resultado em uma peça).
   */
  private juntarCom(b: Feature<Geometry>): void {
    const a = this.juntarA;
    this.juntarA = undefined;
    this.modo.set('parado');
    if (!a || a === b || !this.fonte.hasFeature(a) || b.get('feature_type') === 'pin') {
      this.limparSelecao();
      return;
    }
    const juntos = uniao(this.poly(a), this.poly(b));
    if (partes(juntos).filter((p) => areaHa(p) * 10_000 >= LASCA_M2).length > 1) {
      this.limparSelecao();
      this.mostrarNota('Só dá para juntar áreas vizinhas (que encostam uma na outra).');
      return;
    }
    const piquetes = [a, b].filter((f) => f.get('feature_type') === 'paddock');
    piquetes.sort((x, y) => Number(x.get('display_number')) - Number(y.get('display_number')));
    const fica = piquetes[0] ?? a;
    const sai = fica === a ? b : a;
    this.limparSelecao();
    this.fonte.removeFeature(sai);
    fica.setGeometry(this.geom(juntos));
    if (fica.get('feature_type') === 'suggestion') {
      fica.set('area_ha', Number(areaHa(juntos).toFixed(2)));
    }
    this.contarSugestoes();
    this.selecionar(fica);
    this.mostrarNota(fica.get('feature_type') === 'paddock' ? `Juntei no ${rotulo(fica)}.` : 'Juntei as duas áreas.');
    this.registrarPasso();
  }

  // ---------- desenhar piquete e alfinete ----------

  protected iniciarPiquete(): void {
    this.iniciarDesenho('piquete');
  }

  /** ✂ Dividir: risca uma linha de borda a borda no piquete (ou sugestão) selecionado. */
  protected iniciarDividir(): void {
    const f = this.selecionadoAtual();
    if (!f || !['paddock', 'suggestion'].includes(f.get('feature_type'))) return;
    this.alvoCorte = f;
    this.corte.set(true);
    this.iniciarDesenho('piquete');
    if (this.modo() !== 'piquete') {
      this.corte.set(false); // não conseguiu começar
      this.alvoCorte = undefined;
    }
  }

  private dividir(alvo: Feature<Geometry>, linha: Feature<Geometry>): void {
    if (!this.fonte.hasFeature(alvo)) return;
    const gj = this.fmt.writeFeatureObject(linha) as unknown as GjFeature<GjLineString>;
    const pedacos = dividirPorLinha(this.poly(alvo), gj);
    if (pedacos.length < 2) {
      this.mostrarNota('A linha precisa atravessar a área: leve de uma borda até a outra.');
      this.selecionar(alvo);
      return;
    }
    const [maior, ...outros] = pedacos;
    alvo.setGeometry(this.geom(maior));
    const ehPiquete = alvo.get('feature_type') === 'paddock';
    if (!ehPiquete) alvo.set('area_ha', Number(areaHa(maior).toFixed(2)));
    const novos = outros.map((p, i) => {
      if (ehPiquete) return this.novoPiquete(p);
      const s = new Feature<Geometry>({
        feature_type: 'suggestion',
        engine: alvo.get('engine'),
        area_ha: Number(areaHa(p).toFixed(2)),
      });
      s.setGeometry(this.geom(p));
      s.setId(`${alvo.getId()}-c${Date.now()}-${i}`);
      this.fonte.addFeature(s);
      return s;
    });
    this.contarSugestoes();
    this.mostrarNota(
      ehPiquete
        ? `${rotulo(alvo)} dividido: ${[alvo, ...novos].map((f) => rotulo(f)).join(' e ')}.`
        : `Sugestão dividida em ${pedacos.length}.`,
    );
    this.selecionar(alvo);
    this.registrarPasso();
  }

  protected iniciarAlfinete(): void {
    this.iniciarDesenho('alfinete');
  }

  private iniciarDesenho(tipo: 'piquete' | 'alfinete'): void {
    if (!this.map || this.modo() !== 'parado' || this.somenteLeitura()) return;
    this.limparSelecao();
    this.select?.setActive(false);
    this.modify?.setActive(false);

    // No toque, piquete é pela mira: o mapa anda livre e "+ Ponto" marca o canto que está
    // sob a mira (preciso em lugar apertado; o dedo não tapa o ponto).
    if (tipo === 'piquete' && this.toque) {
      this.iniciarMira();
      return;
    }
    // No mouse: clica nos cantos. Durante o desenho, toque duplo não dá zoom.
    this.draw = new Draw({ type: tipo === 'piquete' ? (this.corte() ? 'LineString' : 'Polygon') : 'Point' });
    this.zoomDuploToque(false);
    this.draw.on('drawend', (evt) => {
      const f = evt.feature as Feature<Geometry>;
      // Deixa o OpenLayers terminar o evento antes de mexer na fonte.
      const alvo = this.corte() ? this.alvoCorte : undefined;
      setTimeout(() =>
        alvo ? this.dividir(alvo, f) : tipo === 'piquete' ? this.concluirPiquete(f) : this.concluirAlfinete(f),
      );
      this.encerrarDesenho();
    });
    this.grudouEm.clear();
    this.snapDesenho = this.novoSnap();
    this.snapDesenho.setActive(this.ima());
    this.map.addInteraction(this.draw);
    this.map.addInteraction(this.snapDesenho);
    this.modo.set(tipo);
  }

  private concluirPiquete(f: Feature<Geometry>): void {
    f.set('feature_type', 'paddock');
    f.set('display_number', this.proximoNumero());
    this.fonte.addFeature(f);
    if (!this.aplicarRegras(f)) {
      this.fonte.removeFeature(f); // recusado: o número volta a ficar livre
      return;
    }
    if (!this.nota()) this.avisarGrudou();
    else this.grudouEm.clear();
    this.recortarSugestoes(f);
    if (this.fonte.hasFeature(f)) this.selecionar(f);
    this.registrarPasso();
  }

  private concluirAlfinete(f: Feature<Geometry>): void {
    f.set('feature_type', 'pin');
    f.set('pin_type', 'bebedouro');
    if (!this.alfineteDentro(f)) return;
    this.fonte.addFeature(f);
    this.selecionar(f); // abre o cartão para escolher tipo e nome
    this.registrarPasso();
  }

  private alfineteDentro(f: Feature<Geometry>): boolean {
    const cerca = this.cerca();
    if (!cerca) return true;
    const ponto = this.fmt.writeFeatureObject(f) as unknown as GjFeature<GjPoint>;
    if (pontoDentro(ponto, cerca)) return true;
    this.mostrarNota('O alfinete precisa ficar dentro da sua propriedade.');
    return false;
  }

  private selecionar(f: Feature<Geometry>): void {
    this.select?.getFeatures().clear();
    this.select?.getFeatures().push(f);
    this.atualizarCartao();
  }

  // ---------- mira ----------

  private iniciarMira(): void {
    if (!this.map) return;
    this.pontos = [];
    this.grudouPonto = [];
    this.fonteMira.clear();
    this.camadaMira = new VectorLayer({
      source: this.fonteMira,
      zIndex: 50,
      style: (f) => {
        const t = f.getGeometry()?.getType();
        if (t === 'Point') {
          return new Style({
            image: new CircleStyle({ radius: 6, fill: new Fill({ color: '#FF8A00' }), stroke: new Stroke({ color: '#fff', width: 2 }) }),
          });
        }
        if (f.get('previa')) return new Style({ stroke: new Stroke({ color: '#FFFFFF', width: 2, lineDash: [6, 6] }) });
        return new Style({
          stroke: new Stroke({ color: '#FF8A00', width: 3 }),
          fill: new Fill({ color: 'rgba(255, 138, 0, 0.18)' }),
        });
      },
    });
    this.map.addLayer(this.camadaMira);
    this.grudouEm.clear();
    this.snapDesenho = this.novoSnap();
    this.snapDesenho.setActive(false); // só usamos o snapTo; não mexe nos toques do mapa
    this.map.addInteraction(this.snapDesenho);
    this.ouvinteMira = this.map.getView().on('change:center', () => this.atualizarMira());
    this.nPontos.set(0);
    this.mira.set(true);
    this.modo.set('piquete');
    this.atualizarMira();
  }

  /** Onde o próximo ponto cai: o centro da tela, grudado na cerca/vizinho se estiver perto. */
  private pontoDaMira(): { c: number[]; onde: string | null } | null {
    const map = this.map;
    const centro = map?.getView().getCenter();
    if (!map || !centro) return null;
    if (this.ima() && this.snapDesenho) {
      const r = this.snapDesenho.snapTo(map.getPixelFromCoordinate(centro), centro, map);
      if (r?.vertex) {
        const f = r.feature;
        const onde = f ? (f.get('feature_type') === 'rural_property' ? 'na cerca' : `no ${rotulo(f as Feature<Geometry>)}`) : null;
        return { c: [...r.vertex], onde };
      }
    }
    return { c: [...centro], onde: null };
  }

  /** Redesenha a prévia: cantos marcados + linha tracejada até a mira. */
  private atualizarMira(): void {
    const p = this.pontoDaMira();
    this.miraGruda.set(!!p?.onde);
    this.fonteMira.clear();
    const pts = this.pontos;
    for (const c of pts) this.fonteMira.addFeature(new Feature(new Point(c)));
    const linha = this.corte();
    if (pts.length >= 3 && !linha) this.fonteMira.addFeature(new Feature(new Polygon([[...pts, pts[0]]])));
    else if (pts.length >= 2) this.fonteMira.addFeature(new Feature(new LineString(pts)));
    if (p && pts.length) {
      const ult = pts[pts.length - 1];
      const previa = new Feature(new LineString(pts.length >= 2 && !linha ? [ult, p.c, pts[0]] : [ult, p.c]));
      previa.set('previa', true);
      this.fonteMira.addFeature(previa);
    }
  }

  protected marcarPonto(): void {
    const p = this.pontoDaMira();
    if (!p) return;
    const ult = this.pontos[this.pontos.length - 1];
    if (ult && Math.hypot(ult[0] - p.c[0], ult[1] - p.c[1]) < 0.5) {
      this.mostrarNota('Mova o mapa até o próximo canto antes de marcar.');
      return;
    }
    this.pontos.push(p.c);
    this.grudouPonto.push(p.onde);
    this.nPontos.set(this.pontos.length);
    this.atualizarMira();
  }

  private fecharMira(): void {
    const alvo = this.corte() ? this.alvoCorte : undefined;
    if (alvo) {
      if (this.pontos.length < 2) {
        this.mostrarNota('Marque pelo menos 2 pontos, de uma borda à outra.');
        return;
      }
      const linha = new Feature<Geometry>(new LineString(this.pontos));
      this.encerrarDesenho();
      this.dividir(alvo, linha);
      return;
    }
    if (this.pontos.length < 3) {
      this.mostrarNota('Marque pelo menos 3 cantos.');
      return;
    }
    const f = new Feature<Geometry>(new Polygon([[...this.pontos, this.pontos[0]]]));
    for (const onde of this.grudouPonto) if (onde) this.grudouEm.add(onde);
    this.encerrarDesenho();
    this.concluirPiquete(f);
  }

  private limparMira(): void {
    if (this.ouvinteMira) unByKey(this.ouvinteMira);
    this.ouvinteMira = undefined;
    if (this.camadaMira) this.map?.removeLayer(this.camadaMira);
    this.camadaMira = undefined;
    this.fonteMira.clear();
    this.pontos = [];
    this.grudouPonto = [];
    this.nPontos.set(0);
    this.mira.set(false);
  }

  @HostListener('document:keydown.escape')
  protected cancelarDesenho(): void {
    if (this.modo() === 'juntar') {
      this.cancelarJuntar();
      return;
    }
    this.draw?.abortDrawing();
    this.encerrarDesenho();
  }

  protected desfazerPonto(): void {
    if (this.modo() !== 'piquete') return;
    if (this.mira()) {
      this.pontos.pop();
      this.grudouPonto.pop();
      this.nPontos.set(this.pontos.length);
      this.atualizarMira();
      return;
    }
    this.draw?.removeLastPoint();
  }

  @HostListener('document:keydown.backspace', ['$event'])
  protected backspace(evt: Event): void {
    const alvo = evt.target as HTMLElement | null;
    if (alvo && (alvo.tagName === 'INPUT' || alvo.tagName === 'TEXTAREA' || alvo.tagName === 'SELECT')) return;
    this.desfazerPonto();
  }

  /** Snap que anota onde grudou (cerca ou nome do piquete). */
  private novoSnap(): Snap {
    const snap = new Snap({ source: this.fonte, pixelTolerance: this.toque ? 10 : 12 });
    snap.on('snap', (e: SnapEvent) => {
      const f = e.feature;
      if (!f || f === this.selecionadoAtual()) return;
      this.grudouEm.add(f.get('feature_type') === 'rural_property' ? 'na cerca' : `no ${rotulo(f)}`);
    });
    return snap;
  }

  /** Tecla 🧲 Grudar: liga/desliga o ímã (vale para desenhar e para editar). */
  protected alternarIma(): void {
    const ligado = !this.ima();
    this.ima.set(ligado);
    this.snapEdicao?.setActive(ligado);
    this.snapDesenho?.setActive(ligado && !this.mira()); // na mira o ímã é aplicado no "+ Ponto"
    if (this.mira()) this.atualizarMira();
    try {
      localStorage.setItem('webgis-ima', ligado ? 'on' : 'off');
    } catch {
      /* navegador sem armazenamento: só não lembra a escolha */
    }
    this.mostrarNota(ligado ? 'Grudar Piquetes ligado: o traço encosta na cerca e nos vizinhos.' : 'Grudar Piquetes desligado: dá para deixar espaço (corredor) entre piquetes.');
  }

  /** Aviso no topo: "Grudou no Piquete 2" (some sozinho). */
  private avisarGrudou(): void {
    if (!this.grudouEm.size) return;
    const onde = [...this.grudouEm].join(' e ');
    this.grudouEm.clear();
    this.mostrarNota(`Grudou ${onde}. Para deixar espaço, desligue Grudar Piquetes.`);
  }

  /** Liga/desliga o zoom do toque duplo (atrapalha fechar o piquete no celular). */
  private zoomDuploToque(ativo: boolean): void {
    this.map?.getInteractions().forEach((i) => {
      if (i instanceof DoubleClickZoom) i.setActive(ativo);
    });
  }

  /** Botão "✓ Fechar piquete" (desenho por cantos). */
  protected fecharPiquete(): void {
    if (this.modo() !== 'piquete') return;
    if (this.mira()) this.fecharMira();
    else this.draw?.finishDrawing();
  }

  protected recarregar(): void {
    window.location.reload();
  }

  private encerrarDesenho(): void {
    // Religa o zoom do toque duplo depois que o OpenLayers terminar o evento do desenho.
    setTimeout(() => this.zoomDuploToque(true), 300);
    if (this.draw) this.map?.removeInteraction(this.draw);
    if (this.snapDesenho) this.map?.removeInteraction(this.snapDesenho);
    this.draw = undefined;
    this.snapDesenho = undefined;
    this.limparMira();
    this.corte.set(false);
    this.alvoCorte = undefined;
    this.modo.set('parado');
    this.select?.setActive(true);
    this.modify?.setActive(true);
  }

  // ---------- Voltar / Refazer ----------

  /** Piquetes e alfinetes como texto (a cerca não muda, fica de fora). */
  private foto(): string {
    return this.fmt.writeFeatures(this.editaveis(), { decimals: 7 });
  }

  private editaveis(): Feature<Geometry>[] {
    return this.fonte.getFeatures().filter((f) => f.get('feature_type') !== 'rural_property');
  }

  /** O primeiro passo é o mapa como abriu: dá para voltar até ele. */
  private iniciarHistorico(): void {
    this.historico = [this.foto()];
    this.posicao = 0;
    this.atualizarHistorico();
  }

  /** Fim de uma ação (fechar, arrastar, apagar, renomear…). Se nada mudou, não vira passo. */
  private registrarPasso(): void {
    if (!this.historico.length) return;
    const agora = this.foto();
    if (agora === this.historico[this.posicao]) return;
    this.historico = this.historico.slice(0, this.posicao + 1); // ação nova descarta o "Refazer"
    this.historico.push(agora);
    if (this.historico.length > LIMITE_PASSOS + 1) this.historico.shift();
    this.posicao = this.historico.length - 1;
    this.atualizarHistorico();
  }

  protected voltar(): void {
    this.irPara(this.posicao - 1, 'Voltei um passo.');
  }

  protected refazer(): void {
    this.irPara(this.posicao + 1, 'Refiz o passo.');
  }

  /** Troca piquetes e alfinetes pela foto daquele passo; o salvar automático grava. */
  private irPara(pos: number, mensagem: string): void {
    if (pos < 0 || pos >= this.historico.length || this.modo() !== 'parado' || this.somenteLeitura()) return;
    this.limparSelecao();
    this.editaveis().forEach((f) => this.fonte.removeFeature(f));
    this.fonte.addFeatures(this.fmt.readFeatures(this.historico[pos]) as Feature<Geometry>[]);
    this.posicao = pos;
    this.atualizarHistorico();
    this.contarSugestoes();
    this.mostrarNota(mensagem);
  }

  private atualizarHistorico(): void {
    this.podeVoltar.set(this.posicao > 0);
    this.podeRefazer.set(this.posicao < this.historico.length - 1);
  }

  /** Ctrl/⌘+Z volta (desenhando: desfaz o último ponto); Ctrl/⌘+Shift+Z ou Ctrl+Y refaz. */
  @HostListener('document:keydown', ['$event'])
  protected atalhos(evt: KeyboardEvent): void {
    if (!(evt.ctrlKey || evt.metaKey)) return;
    const tecla = evt.key.toLowerCase();
    if (tecla !== 'z' && tecla !== 'y') return;
    const alvo = evt.target as HTMLElement | null;
    if (alvo && (alvo.tagName === 'INPUT' || alvo.tagName === 'TEXTAREA' || alvo.tagName === 'SELECT')) return;
    evt.preventDefault();
    if (tecla === 'y' || evt.shiftKey) this.refazer();
    else if (this.modo() === 'piquete') this.desfazerPonto();
    else this.voltar();
  }

  // ---------- "Terminei" ----------

  protected async terminei(): Promise<void> {
    if (this.token) {
      await this.terminarNaApi(this.token);
      return;
    }
    this.cancelarDesenho();
    this.limparSelecao();
    // Sugestões não aceitas não entram: só o que o produtor confirmou vira piquete.
    const atuais = this.fonte
      .getFeatures()
      .filter((f) => !['rural_property', 'suggestion'].includes(f.get('feature_type')))
      .sort((a, b) => (Number(a.get('display_number')) || 0) - (Number(b.get('display_number')) || 0));
    const ids = new Set(atuais.map((f) => String(f.getId() ?? '')));
    const novos: string[] = [];
    const alterados: string[] = [];
    const alfinetes: string[] = [];
    for (const f of atuais) {
      const antes = this.inicial.get(String(f.getId() ?? ''));
      if (f.get('feature_type') === 'pin') {
        if (!antes) alfinetes.push(rotulo(f));
        continue;
      }
      if (!antes) novos.push(rotulo(f));
      else if (antes.geom !== this.geomTexto(f) || antes.rotulo !== rotulo(f)) alterados.push(rotulo(f));
    }
    const apagados = [...this.inicial.entries()].filter(([id]) => !ids.has(id)).map(([, v]) => v.rotulo);

    const saida = {
      type: 'FeatureCollection',
      features: this.fonte.getFeatures().filter((f) => f.get('feature_type') !== 'suggestion').map((f) => {
        const obj = this.fmt.writeFeatureObject(f, { decimals: 7 });
        const tipo = f.get('feature_type');
        obj.properties = {
          feature_type: tipo,
          ...(tipo === 'paddock' ? { display_number: f.get('display_number') } : {}),
          ...(tipo === 'pin' ? { pin_type: f.get('pin_type') } : {}),
          name: tipo === 'rural_property' ? f.get('feature_id') : rotulo(f),
          ...(tipo !== 'pin' ? { area_ha: Number(areaHa(this.poly(f)).toFixed(4)) } : {}),
          origem: this.inicial.has(String(f.getId() ?? '')) ? 'chat' : 'mapa',
        };
        return obj;
      }),
    };
    this.resumo.set({ novos, alterados, apagados, alfinetes, geojson: JSON.stringify(saida, null, 2) });
  }

  /** "Terminei" com link: salva o que faltar, avisa a API e trava o mapa. */
  private async terminarNaApi(token: string): Promise<void> {
    this.cancelarDesenho();
    this.limparSelecao();
    if (this.salvar() !== 'salvo' && !(await this.salvarAgora())) {
      this.mostrarNota('Não consegui salvar as últimas alterações. Confira a internet e tente de novo.');
      return;
    }
    try {
      const r = await api.terminar(token);
      this.enviado.set(true);
      this.travar(
        r.notified
          ? 'Pronto! Suas alterações foram enviadas. Confira no WhatsApp para confirmar.'
          : 'Pronto! Volte ao WhatsApp e mande um oi para confirmar as alterações.',
      );
    } catch (e) {
      this.mostrarNota(e instanceof ErroApi ? e.message : String(e));
    }
  }

  protected fecharResumo(): void {
    this.resumo.set(null);
  }

  protected async copiarGeojson(): Promise<void> {
    const r = this.resumo();
    if (!r) return;
    await navigator.clipboard.writeText(r.geojson);
    this.mostrarNota('GeoJSON copiado.');
  }

  protected baixarGeojson(): void {
    const r = this.resumo();
    if (!r) return;
    const url = URL.createObjectURL(new Blob([r.geojson], { type: 'application/geo+json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'fazenda-editada.geojson';
    a.click();
    URL.revokeObjectURL(url);
  }

  // ---------- mensagens ----------

  private mostrarNota(texto: string): void {
    this.nota.set(texto);
    clearTimeout(this.notaTimer);
    this.notaTimer = setTimeout(() => this.nota.set(null), 5000);
  }
}
