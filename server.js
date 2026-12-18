import { useState, useEffect } from 'react';
import castleVideo from './assets/castle.mp4';
import raceBg from './assets/race-bg.jpg';
import humanImg from './assets/human.png';
import dwarfImg from './assets/dwarf.png';
import barbarianImg from './assets/barbarian.png';
import orcImg from './assets/orc.png';
import cityBg from './assets/city-bg-class.png';
import { BottomMenu, TabKey } from './components/BottomMenu';
import palaceImg from './assets/palace.png';

const API_URL = 'https://kingdoms-world-server.onrender.com';

type BuildingKey = 'townhall' | 'sawmill' | 'quarry' | 'farm' | 'goldmine' | 'barracks' | 'warehouse' | 'alchemist';
type UnitKey = 'warrior' | 'archer' | 'cavalry';
type RaceKey = 'human' | 'dwarf' | 'barbarian' | 'orc';

type Player = { id: number; username: string; email?: string; role: string; race?: string | null; crystals: number };
type City = { id: number; name: string; level: number; gold: number; wood: number; stone: number; food: number; science: number; steel?: number; population: number; max_population: number; storage_limit: number; x: number; y: number };
type Building = { id: number; city_id: number; type: BuildingKey; level: number; grid_x: number | null; grid_y: number | null };
type Army = { id: number; city_id: number; unit_type: UnitKey; count: number };
type LogEntry = { id: number; message: string; created_at: string };
type MapCell = { id: number; x: number; y: number; type: string; owner_city_id: number | null; name: string | null };

type State = {
  player: Player;
  city: City;
  buildings: Building[];
  army: Army[];
  log: LogEntry[];
  map: MapCell[];
};

type AdminPlayer = { id: number; username: string; email?: string; role: string; race?: string | null; crystals: number; created_at?: string };

type WorldInfo = {
  id: number;
  name: string;
  description: string;
  is_active: boolean;
  bonus_gold?: number;
  bonus_wood?: number;
  bonus_stone?: number;
  bonus_food?: number;
  bonus_science?: number;
  bonus_population?: number;
  bonus_speed?: number;
  bonus_attack?: number;
  bonus_storage?: number;
  build_speed?: number;
  recruit_speed?: number;
  pve_difficulty?: number;
  loot_bonus?: number;
};

const RACES: Record<RaceKey, { name: string; image: string; bonus1: string; bonus2: string; desc: string }> = {
  human:     { name: 'Люди',     image: humanImg,     bonus1: 'Золото +20%',  bonus2: '', desc: 'Торговцы и строители' },
  dwarf:     { name: 'Гномы',    image: dwarfImg,     bonus1: 'Дерево +20%',  bonus2: '', desc: 'Кузнецы и шахтёры' },
  barbarian: { name: 'Варвары',  image: barbarianImg, bonus1: 'Камень +20%',  bonus2: '', desc: 'Воины и охотники' },
  orc:       { name: 'Орки',     image: orcImg,       bonus1: 'Сталь +20%',   bonus2: '', desc: 'Лесные и быстрые' },
};

const BUILDING_NAMES: Record<BuildingKey, { name: string; desc: string; cost: Record<string, number> }> = {
  townhall:  { name: 'Ратуша',        desc: 'Увеличивает лимит построек', cost: { wood: 100, stone: 80, gold: 50 } },
  sawmill:   { name: 'Лесопилка',     desc: '+8 дерева/тик',              cost: { wood: 60,  stone: 40 } },
  quarry:    { name: 'Карьер',         desc: '+6 камня/тик',               cost: { wood: 60,  stone: 40 } },
  farm:      { name: 'Ферма',         desc: '+10 еды/тик',                cost: { wood: 50,  stone: 30 } },
  goldmine:  { name: 'Золотая шахта', desc: '+6 золота/тик',              cost: { wood: 80,  stone: 60 } },
  barracks:  { name: 'Казарма',       desc: 'Позволяет нанимать войска',  cost: { wood: 120, stone: 100, gold: 80 } },
  warehouse: { name: 'Склад',         desc: 'Увеличивает лимит хранения', cost: { wood: 70,  stone: 50 } },
  alchemist: { name: 'Лаборатория',   desc: '+4 науки/тик',               cost: { wood: 100, stone: 80, gold: 60 } },
};

const UNIT_NAMES: Record<UnitKey, { name: string; icon: string }> = {
  warrior: { name: 'Воин',     icon: '🗡' },
  archer:  { name: 'Лучник',   icon: '🏹' },
  cavalry: { name: 'Кавалерия', icon: '🐎' },
};

const RESOURCE_NAMES: Record<string, string> = {
  gold: 'Золото', wood: 'Дерево', stone: 'Камень', food: 'Еда', science: 'Наука',
};

async function api(path: string, method = 'GET', body?: any, token?: string) {
  const headers: any = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`${API_URL}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Ошибка сервера');
  return data;
}

function GoldIcon({ size = 24 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" fill="#e8c547" stroke="#8a6d1a" strokeWidth="2" /><circle cx="12" cy="12" r="5" fill="#f5d76e" /><circle cx="12" cy="12" r="2" fill="#8a6d1a" /></svg>;
}
function WoodIcon({ size = 24 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none"><rect x="3" y="8" width="18" height="8" rx="4" fill="#8b5a2b" stroke="#5a3a1a" strokeWidth="2" /><ellipse cx="6" cy="12" rx="2" ry="4" fill="#c89b6a" /><ellipse cx="6" cy="12" rx="1" ry="2" fill="#5a3a1a" /></svg>;
}
function StoneIcon({ size = 24 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none"><path d="M4 18 L8 6 L16 4 L20 14 L14 20 Z" fill="#9a9a9a" stroke="#5a5a5a" strokeWidth="2" strokeLinejoin="round" /><path d="M8 6 L10 12 L14 20" stroke="#6a6a6a" strokeWidth="1.5" fill="none" /></svg>;
}
function FoodIcon({ size = 24 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none"><path d="M5 18 Q5 8 12 6 Q19 8 19 18" fill="#d9a441" stroke="#8a6d1a" strokeWidth="2" /><path d="M12 6 V18 M8 10 Q12 8 16 10 M7 14 Q12 12 17 14" stroke="#8a6d1a" strokeWidth="1.5" fill="none" /></svg>;
}
function SteelIcon({ size = 24 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none"><path d="M5 18 L12 4 L19 18 Z" fill="#8a8f99" stroke="#4a4f59" strokeWidth="2" strokeLinejoin="round" /><path d="M8 14 H16" stroke="#c0c5cc" strokeWidth="1.5" /></svg>;
}

function BuildingIcon({ type, size = 28 }: { type: BuildingKey; size?: number }) {
  const c = '#e8c547';
  switch (type) {
    case 'townhall':
      return <svg width={size} height={size} viewBox="0 0 24 24" fill="none"><path d="M3 21 H21 M5 21 V10 L12 4 L19 10 V21" stroke={c} strokeWidth="2" fill="rgba(232,197,71,0.15)" /><path d="M9 21 V14 H15 V21" stroke={c} strokeWidth="1.5" /></svg>;
    case 'sawmill':
      return <svg width={size} height={size} viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="8" stroke={c} strokeWidth="2" fill="rgba(232,197,71,0.1)" /><circle cx="12" cy="12" r="2" fill={c} /><path d="M12 4 V8 M12 16 V20 M4 12 H8 M16 12 H20" stroke={c} strokeWidth="1.5" /></svg>;
    case 'quarry':
      return <svg width={size} height={size} viewBox="0 0 24 24" fill="none"><path d="M4 20 L8 8 L16 6 L20 16 L14 20 Z" stroke={c} strokeWidth="2" fill="rgba(232,197,71,0.1)" /><path d="M8 8 L10 14 L14 20" stroke={c} strokeWidth="1.5" /></svg>;
    case 'farm':
      return <svg width={size} height={size} viewBox="0 0 24 24" fill="none"><path d="M12 21 V10" stroke={c} strokeWidth="2" /><path d="M12 10 Q7 8 7 4 Q12 4 12 10 Z M12 10 Q17 8 17 4 Q12 4 12 10 Z" stroke={c} strokeWidth="1.5" fill="rgba(232,197,71,0.15)" /><path d="M8 21 H16" stroke={c} strokeWidth="2" /></svg>;
    case 'goldmine':
      return <svg width={size} height={size} viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="7" stroke={c} strokeWidth="2" fill="rgba(232,197,71,0.15)" /><path d="M12 5 L14 9 L18 9 L15 12 L16 16 L12 14 L8 16 L9 12 L6 9 L10 9 Z" fill={c} /></svg>;
    case 'barracks':
      return <svg width={size} height={size} viewBox="0 0 24 24" fill="none"><path d="M5 20 L19 6 M19 20 L5 6" stroke={c} strokeWidth="2" /><path d="M5 6 L9 8 L8 10 Z M19 6 L15 8 L16 10 Z" fill={c} /></svg>;
    case 'warehouse':
      return <svg width={size} height={size} viewBox="0 0 24 24" fill="none"><rect x="4" y="10" width="16" height="10" stroke={c} strokeWidth="2" fill="rgba(232,197,71,0.1)" /><path d="M4 10 L12 4 L20 10 M9 20 V14 H15 V20" stroke={c} strokeWidth="1.5" /></svg>;
    case 'alchemist':
      return <svg width={size} height={size} viewBox="0 0 24 24" fill="none"><path d="M9 3 H15 M10 3 V8 L5 19 A2 2 0 0 0 7 21 H17 A2 2 0 0 0 19 19 L14 8 V3" stroke={c} strokeWidth="2" fill="rgba(232,197,71,0.1)" /><circle cx="12" cy="16" r="2" fill={c} /></svg>;
  }
}

function LoginScreen({ onLogin, onRegister }: { onLogin: (token: string) => void; onRegister: (token: string) => void }) {
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isRegister, setIsRegister] = useState(false);
  const [remember, setRemember] = useState(true);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault(); setError(''); setLoading(true);
    try {
      const body: any = { username: username.trim(), password };
      if (isRegister) body.email = email.trim();
      const data = await api(isRegister ? '/api/register' : '/api/login', 'POST', body);
      if (remember) localStorage.setItem('token', data.token);
      if (isRegister) onRegister(data.token); else onLogin(data.token);
    } catch (err: any) { setError(err.message); }
    setLoading(false);
  };

  return (
    <div style={{ position: 'fixed', inset: 0, width: '100vw', height: '100vh', background: '#000', display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'Georgia, serif', color: '#f0e6d2', overflow: 'hidden', zIndex: 9999 }}>
      <video src={castleVideo} autoPlay loop muted playsInline style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }} />
      <div style={{ position: 'absolute', inset: 0, background: 'linear-gradient(180deg, rgba(0,0,0,0.25) 0%, rgba(0,0,0,0.15) 30%, rgba(0,0,0,0.6) 65%, rgba(0,0,0,0.9) 100%)', pointerEvents: 'none' }} />

      <div style={{ position: 'absolute', top: '6%', left: '50%', transform: 'translateX(-50%)', padding: '10px 32px', borderRadius: 40, background: 'rgba(20, 35, 20, 0.85)', border: '2px solid #6ba368', boxShadow: '0 0 30px rgba(107,163,104,0.6)', textAlign: 'center', backdropFilter: 'blur(4px)', zIndex: 10 }}>
        <div style={{ fontSize: 'clamp(16px, 2.2vw, 24px)', letterSpacing: '0.08em', color: '#8fd18f', fontWeight: 700, textShadow: '0 2px 8px rgba(0,0,0,0.9)', whiteSpace: 'nowrap' }}>Мир королевств</div>
        <div style={{ marginTop: 2, fontSize: 10, letterSpacing: '0.35em', color: '#7ec8e3' }}>ЛЕГЕНДА НАЧИНАЕТСЯ ЗДЕСЬ</div>
      </div>

      <form onSubmit={handleSubmit} style={{ position: 'absolute', bottom: '4%', left: '50%', transform: 'translateX(-50%)', width: 'min(420px, 92vw)', background: 'linear-gradient(180deg, rgba(20,30,20,0.95), rgba(10,18,15,0.98))', border: '2px solid #6ba368', borderRadius: 14, padding: '16px 20px', boxShadow: '0 12px 40px rgba(0,0,0,0.85), 0 0 30px rgba(107,163,104,0.3)', display: 'flex', flexDirection: 'column', gap: 8, zIndex: 10 }}>
        <div style={{ textAlign: 'center', fontSize: 15, color: '#7ec8e3', letterSpacing: '0.1em', fontWeight: 700 }}>{isRegister ? 'Регистрация' : 'Вход в королевство'}</div>

        {error && (<div style={{ background: 'rgba(184,74,58,0.35)', border: '1px solid #b84a3a', borderRadius: 6, padding: 6, fontSize: 11, color: '#ffb0a0', textAlign: 'center' }}>{error}</div>)}

        {isRegister && (<input type="email" value={email} onChange={e => setEmail(e.target.value)} placeholder="Email (для восстановления пароля)" style={{ width: '100%', padding: '9px 12px', background: '#0e1a14', border: '1px solid #4a7a5a', borderRadius: 6, color: '#d8f0e0', fontSize: 13, fontFamily: 'Georgia, serif', outline: 'none', boxSizing: 'border-box' }} />)}

        <div style={{ display: 'flex', gap: 8 }}>
          <input type="text" value={username} onChange={e => setUsername(e.target.value)} placeholder="Имя правителя" autoFocus style={{ flex: 1, padding: '9px 12px', background: '#0e1a14', border: '1px solid #4a7a5a', borderRadius: 6, color: '#d8f0e0', fontSize: 13, fontFamily: 'Georgia, serif', outline: 'none' }} />

          <div style={{ flex: 1, position: 'relative' }}>
            <input type={showPassword ? 'text' : 'password'} value={password} onChange={e => setPassword(e.target.value)} placeholder="Пароль" style={{ width: '100%', padding: '9px 36px 9px 12px', background: '#0e1a14', border: '1px solid #4a7a5a', borderRadius: 6, color: '#d8f0e0', fontSize: 13, fontFamily: 'Georgia, serif', outline: 'none', boxSizing: 'border-box' }} />
            <button type="button" onClick={() => setShowPassword(!showPassword)} style={{ position: 'absolute', right: 6, top: '50%', transform: 'translateY(-50%)', background: 'transparent', border: 'none', cursor: 'pointer', color: '#7ec8e3', fontSize: 16, padding: 4, lineHeight: 1 }}>{showPassword ? '🙈' : '👁'}</button>
          </div>
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11, color: '#8fa898' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}><input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} style={{ cursor: 'pointer' }} />Запомнить меня</label>
          <span style={{ color: '#7ec8e3', cursor: 'pointer', textDecoration: 'underline' }} onClick={() => alert('Обратитесь к администратору для восстановления пароля.')}>Забыли пароль?</span>
        </div>

        <button type="submit" disabled={loading} style={{ marginTop: 4, padding: '10px 0', fontSize: 14, letterSpacing: '0.1em', fontFamily: 'Georgia, serif', fontWeight: 700, background: 'linear-gradient(180deg, #8fd18f, #4a7fb8)', color: '#0a1a10', border: '2px solid #7ec8e3', borderRadius: 8, cursor: loading ? 'wait' : 'pointer', boxShadow: '0 4px 16px rgba(107,163,104,0.5)', opacity: loading ? 0.7 : 1 }}>{loading ? '...' : (isRegister ? '⚔ ЗАРЕГИСТРИРОВАТЬСЯ ⚔' : '⚔ ВОЙТИ ⚔')}</button>

        <div style={{ textAlign: 'center', fontSize: 11, color: '#8fa898' }}>
          {isRegister ? 'Уже есть аккаунт?' : 'Нет аккаунта?'}{' '}
          <span style={{ color: '#7ec8e3', cursor: 'pointer', textDecoration: 'underline' }} onClick={() => { setIsRegister(!isRegister); setError(''); }}>{isRegister ? 'Войти' : 'Зарегистрироваться'}</span>
        </div>
      </form>
    </div>
  );
}

function WorldSelectScreen({ onSelect, onLogout }: { onSelect: (worldId: number, worldName: string) => void; onLogout: () => void }) {
  const [worlds, setWorlds] = useState<WorldInfo[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [loading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const load = async () => {
      try {
        const data = await api('/api/worlds');
        setWorlds(data.worlds || []);
        if (data.worlds && data.worlds.length > 0) setSelected(data.worlds[0].id);
      } catch (err: any) { setError(err.message); }
    };
    load();
  }, []);

  const handleContinue = () => {
    if (!selected) return;
    const world = worlds.find(w => w.id === selected);
    if (!world) return;
    onSelect(world.id, world.name);
  };

  return (
    <div style={{ position: 'fixed', inset: 0, width: '100vw', height: '100vh', background: '#000', display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'Georgia, serif', color: '#f0e6d2', overflow: 'hidden', zIndex: 9999 }}>
      <img src={raceBg} alt="Мир" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }} />
      <div style={{ position: 'absolute', inset: 0, background: 'linear-gradient(180deg, rgba(0,0,0,0.3) 0%, rgba(0,0,0,0.2) 50%, rgba(0,0,0,0.85) 100%)', pointerEvents: 'none' }} />

      <button onClick={onLogout} style={{ position: 'absolute', top: 16, right: 16, zIndex: 20, padding: '8px 16px', background: 'rgba(184,74,58,0.3)', border: '1px solid #b84a3a', borderRadius: 10, color: '#ffb0a0', fontFamily: 'Georgia, serif', fontSize: 12, cursor: 'pointer' }}>Выйти</button>

      <div style={{ position: 'absolute', top: '5%', left: '50%', transform: 'translateX(-50%)', padding: '10px 32px', borderRadius: 40, background: 'rgba(20, 35, 20, 0.85)', border: '2px solid #6ba368', boxShadow: '0 0 30px rgba(107,163,104,0.6)', textAlign: 'center', backdropFilter: 'blur(4px)', zIndex: 10 }}>
        <div style={{ fontSize: 'clamp(16px, 2.2vw, 24px)', letterSpacing: '0.08em', color: '#8fd18f', fontWeight: 700, textShadow: '0 2px 8px rgba(0,0,0,0.9)', whiteSpace: 'nowrap' }}>Выбор королевства</div>
      </div>

      <div style={{ position: 'relative', zIndex: 10, width: 'min(760px, 94vw)', background: 'linear-gradient(180deg, rgba(20,30,20,0.95), rgba(10,18,15,0.98))', border: '3px solid #6ba368', borderRadius: 16, padding: '20px 24px', boxShadow: '0 20px 60px rgba(0,0,0,0.85), 0 0 40px rgba(107,163,104,0.3)', display: 'flex', flexDirection: 'column', gap: 14 }}>
        {error && (<div style={{ background: 'rgba(184,74,58,0.35)', border: '1px solid #b84a3a', borderRadius: 6, padding: 6, fontSize: 11, color: '#ffb0a0', textAlign: 'center' }}>{error}</div>)}

        {worlds.map(w => {
          const active = selected === w.id;
          return (
            <button key={w.id} type="button" onClick={() => setSelected(w.id)} style={{ padding: '14px 18px', background: active ? 'linear-gradient(180deg, rgba(143,209,143,0.25), rgba(74,127,184,0.25))' : 'rgba(14,26,20,0.7)', border: active ? '2px solid #7ec8e3' : '1px solid #4a7a5a', borderRadius: 12, cursor: 'pointer', color: active ? '#e8f6ff' : '#b8d0c0', fontFamily: 'Georgia, serif', textAlign: 'left', transition: 'all 0.25s ease', boxShadow: active ? '0 0 20px rgba(126,200,227,0.5)' : 'none', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 16, fontWeight: 700, color: active ? '#8fd18f' : '#c8b898' }}>{w.name}</div>
                <div style={{ fontSize: 12, color: '#e8c547', marginTop: 2, fontWeight: 700 }}>Тип: экономический</div>
                <div style={{ fontSize: 11, color: '#a8d8b8', marginTop: 6, lineHeight: 1.5 }}>Больше награды за задания · Больше Цитаделей на карте · Цитадель слабее</div>
                <div style={{ fontSize: 11, color: '#a8d8b8', marginTop: 4, lineHeight: 1.5 }}>Кристальная заводь: 30 кристаллов/час · Цитадель 6 ур.: 20 000–50 000 кристаллов · Аукцион: 10–150 кристаллов</div>
              </div>
              {active && <div style={{ fontSize: 18, marginTop: 4 }}>✓</div>}
            </button>
          );
        })}

        <button onClick={handleContinue} disabled={!selected || loading} style={{ padding: '12px 0', fontSize: 15, letterSpacing: '0.12em', fontFamily: 'Georgia, serif', fontWeight: 700, background: 'linear-gradient(180deg, #8fd18f, #4a7fb8)', color: '#0a1a10', border: '2px solid #7ec8e3', borderRadius: 10, cursor: !selected || loading ? 'not-allowed' : 'pointer', boxShadow: '0 6px 24px rgba(107,163,104,0.5)', opacity: !selected || loading ? 0.6 : 1 }}>Продолжить →</button>
      </div>
    </div>
  );
}

function RaceSelectScreen({ onSelect, onLogout }: { onSelect: (race: RaceKey) => void; onLogout: () => void }) {
  const playClick = () => {
    try {
      const ctx = new (window.AudioContext || (window as any).webkitAudioContext)();
      const osc = ctx.createOscillator(); const gain = ctx.createGain();
      osc.type = 'sine'; osc.frequency.value = 660;
      gain.gain.setValueAtTime(0.1, ctx.currentTime); gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.15);
      osc.connect(gain); gain.connect(ctx.destination); osc.start(); osc.stop(ctx.currentTime + 0.15);
    } catch (e) {}
  };
  const [selected, setSelected] = useState<RaceKey>('human');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const handlePlay = async () => {
    const ok = confirm(`Вы уверены, что хотите выбрать расу «${RACES[selected].name}»?\nИзменить её потом будет нельзя.`);
    if (!ok) return;
    playClick();
    setLoading(true); setError('');
    try {
      const token = localStorage.getItem('token');
      await api('/api/set-race', 'POST', { race: selected }, token || undefined);
      onSelect(selected);
    } catch (err: any) { setError(err.message); onSelect(selected); }
    setLoading(false);
  };

  return (
    <div style={{ position: 'fixed', inset: 0, width: '100vw', height: '100vh', background: '#000', display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'Georgia, serif', color: '#f0e6d2', overflow: 'hidden', zIndex: 9999 }}>
      <button onClick={onLogout} style={{ position: 'absolute', top: 16, right: 16, zIndex: 20, padding: '8px 16px', background: 'rgba(184,74,58,0.3)', border: '1px solid #b84a3a', borderRadius: 10, color: '#ffb0a0', fontFamily: 'Georgia, serif', fontSize: 12, cursor: 'pointer' }}>Выйти</button>
      <img src={raceBg} alt="Мир" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }} />
      <div style={{ position: 'absolute', inset: 0, background: 'linear-gradient(180deg, rgba(0,0,0,0.3) 0%, rgba(0,0,0,0.2) 50%, rgba(0,0,0,0.85) 100%)', pointerEvents: 'none' }} />

      <div style={{ position: 'absolute', top: '5%', left: '50%', transform: 'translateX(-50%)', padding: '10px 32px', borderRadius: 40, background: 'rgba(20, 35, 20, 0.85)', border: '2px solid #6ba368', boxShadow: '0 0 30px rgba(107,163,104,0.6)', textAlign: 'center', backdropFilter: 'blur(4px)', zIndex: 10 }}>
        <div style={{ fontSize: 'clamp(16px, 2.2vw, 24px)', letterSpacing: '0.08em', color: '#8fd18f', fontWeight: 700, textShadow: '0 2px 8px rgba(0,0,0,0.9)', whiteSpace: 'nowrap' }}>Выбор расы</div>
        <div style={{ marginTop: 2, fontSize: 10, letterSpacing: '0.35em', color: '#7ec8e3' }}>КЕМ БУДЕТЕ ПРАВИТЬ?</div>
      </div>

      <div style={{ position: 'relative', zIndex: 10, width: 'min(860px, 94vw)', background: 'linear-gradient(180deg, rgba(20,30,20,0.95), rgba(10,18,15,0.98))', border: '3px solid #6ba368', borderRadius: 16, padding: '20px 24px', boxShadow: '0 20px 60px rgba(0,0,0,0.85), 0 0 40px rgba(107,163,104,0.3)', display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 10 }}>
          {(Object.keys(RACES) as RaceKey[]).map(rk => {
            const r = RACES[rk]; const active = selected === rk;
            return (
              <button key={rk} type="button" onClick={() => { playClick(); setSelected(rk); }} style={{ padding: 0, background: active ? 'linear-gradient(180deg, rgba(143,209,143,0.25), rgba(74,127,184,0.25))' : 'rgba(14,26,20,0.7)', border: active ? '2px solid #7ec8e3' : '1px solid #4a7a5a', borderRadius: 12, cursor: 'pointer', color: active ? '#e8f6ff' : '#b8d0c0', fontFamily: 'Georgia, serif', textAlign: 'center', transition: 'all 0.25s ease', transform: active ? 'scale(1.05)' : 'scale(1)', boxShadow: active ? '0 0 25px rgba(126,200,227,0.7)' : 'none', overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
                <div style={{ width: '100%', aspectRatio: '1', overflow: 'hidden' }}><img src={r.image} alt={r.name} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} /></div>
                <div style={{ padding: '6px 4px 8px' }}>
                  <div style={{ fontSize: 14, fontWeight: 700, color: active ? '#8fd18f' : '#c8b898' }}>{r.name}</div>
                  <div style={{ fontSize: 10, color: '#7ec8e3', marginTop: 2 }}>{r.bonus1}</div>
                  {r.bonus2 && <div style={{ fontSize: 10, color: '#7ec8e3' }}>{r.bonus2}</div>}
                </div>
              </button>
            );
          })}
        </div>

        <div style={{ background: 'rgba(14,26,20,0.7)', border: '1px solid #4a7a5a', borderRadius: 10, padding: '10px 14px', textAlign: 'center', fontSize: 13, color: '#c8b898' }}>
          <div><span style={{ color: '#8fd18f', fontWeight: 700 }}>{RACES[selected].name}</span> — {RACES[selected].desc}</div>
          <div style={{ marginTop: 6, fontSize: 12, color: '#7ec8e3' }}>Бонусы: {RACES[selected].bonus1}</div>
        </div>

        {error && (<div style={{ background: 'rgba(184,74,58,0.35)', border: '1px solid #b84a3a', borderRadius: 6, padding: 6, fontSize: 11, color: '#ffb0a0', textAlign: 'center' }}>{error}</div>)}

        <button onClick={handlePlay} disabled={loading} style={{ padding: '12px 0', fontSize: 15, letterSpacing: '0.12em', fontFamily: 'Georgia, serif', fontWeight: 700, background: 'linear-gradient(180deg, #8fd18f, #4a7fb8)', color: '#0a1a10', border: '2px solid #7ec8e3', borderRadius: 10, cursor: loading ? 'wait' : 'pointer', boxShadow: '0 6px 24px rgba(107,163,104,0.5)', opacity: loading ? 0.7 : 1 }}>{loading ? '...' : '⚔ ИГРАТЬ ⚔'}</button>
      </div>
    </div>
  );
}

function AdminPanel({ token }: { token: string }) {
  const [players, setPlayers] = useState<AdminPlayer[]>([]);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [resPlayerId, setResPlayerId] = useState<number | ''>('');
  const [resType, setResType] = useState<string>('gold');
  const [resAmount, setResAmount] = useState<number>(100);
  const [cryPlayerId, setCryPlayerId] = useState<number | ''>('');
  const [cryAmount, setCryAmount] = useState<number>(10);

  const loadPlayers = async () => {
    try { const data = await api('/api/admin/players', 'GET', undefined, token); setPlayers(data.players || []); } catch (err: any) { setError(err.message); }
  };
  useEffect(() => { loadPlayers(); }, []);

  const giveResources = async () => {
    if (!resPlayerId) { setError('Выберите игрока'); return; }
    setError(''); setMessage(''); setLoading(true);
    try {
      await api('/api/admin/resources', 'POST', { playerId: resPlayerId, resource: resType, amount: Number(resAmount) }, token);
      setMessage(`Выдано ${resAmount} ${RESOURCE_NAMES[resType]} игроку #${resPlayerId}`);
      await loadPlayers();
    } catch (err: any) { setError(err.message); }
    setLoading(false);
  };

  const giveCrystals = async () => {
    if (!cryPlayerId) { setError('Выберите игрока'); return; }
    setError(''); setMessage(''); setLoading(true);
    try {
      await api('/api/admin/crystals', 'POST', { playerId: cryPlayerId, amount: Number(cryAmount) }, token);
      setMessage(`Выдано ${cryAmount} кристаллов игроку #${cryPlayerId}`);
      await loadPlayers();
    } catch (err: any) { setError(err.message); }
    setLoading(false);
  };

  const resetRace = async (playerId: number, username: string) => {
    if (!confirm(`Сбросить расу игроку ${username}? Он сможет выбрать расу заново при следующем входе.`)) return;
    setError(''); setMessage(''); setLoading(true);
    try {
      await api('/api/admin/reset-race', 'POST', { playerId }, token);
      setMessage(`Раса игрока ${username} сброшена`);
      await loadPlayers();
    } catch (err: any) { setError(err.message); }
    setLoading(false);
  };

  return (
    <div style={{ position: 'absolute', inset: 0, padding: 20, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 16 }}>
      <h2 style={{ fontSize: 22, color: '#e8c547', textAlign: 'center', textShadow: '0 2px 8px rgba(0,0,0,0.9)' }}>👑 Панель администратора</h2>

      {error && <div style={{ background: 'rgba(184,74,58,0.5)', border: '1px solid #b84a3a', borderRadius: 8, padding: 8, color: '#ffb0a0', textAlign: 'center' }}>{error}</div>}
      {message && <div style={{ background: 'rgba(74,127,184,0.4)', border: '1px solid #7ec8e3', borderRadius: 8, padding: 8, color: '#a0d8ff', textAlign: 'center' }}>{message}</div>}

      <div style={{ background: 'rgba(30,22,16,0.92)', border: '2px solid #c9a227', borderRadius: 12, padding: 14 }}>
        <div style={{ fontSize: 15, color: '#e8c547', fontWeight: 700, marginBottom: 10 }}>📦 Выдать ресурсы</div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
          <select value={resPlayerId} onChange={e => setResPlayerId(e.target.value ? Number(e.target.value) : '')} style={{ padding: 8, background: '#0e1a14', color: '#e8f6ff', border: '1px solid #4a7a5a', borderRadius: 6, fontFamily: 'Georgia, serif' }}>
            <option value="">— игрок —</option>
            {players.map(p => <option key={p.id} value={p.id}>#{p.id} {p.username}</option>)}
          </select>
          <select value={resType} onChange={e => setResType(e.target.value)} style={{ padding: 8, background: '#0e1a14', color: '#e8f6ff', border: '1px solid #4a7a5a', borderRadius: 6, fontFamily: 'Georgia, serif' }}>
            {Object.keys(RESOURCE_NAMES).map(k => <option key={k} value={k}>{RESOURCE_NAMES[k]}</option>)}
          </select>
          <input type="number" value={resAmount} onChange={e => setResAmount(Number(e.target.value))} style={{ padding: 8, width: 100, background: '#0e1a14', color: '#e8f6ff', border: '1px solid #4a7a5a', borderRadius: 6, fontFamily: 'Georgia, serif' }} />
          <button onClick={giveResources} disabled={loading} style={{ padding: '8px 16px', background: 'linear-gradient(180deg, #f5d76e, #b8860b)', color: '#1a1410', border: '1px solid #c9a227', borderRadius: 8, fontFamily: 'Georgia, serif', fontWeight: 700, cursor: 'pointer' }}>Выдать</button>
        </div>
      </div>

      <div style={{ background: 'rgba(30,22,16,0.92)', border: '2px solid #c9a227', borderRadius: 12, padding: 14 }}>
        <div style={{ fontSize: 15, color: '#e8c547', fontWeight: 700, marginBottom: 10 }}>💎 Выдать кристаллы</div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
          <select value={cryPlayerId} onChange={e => setCryPlayerId(e.target.value ? Number(e.target.value) : '')} style={{ padding: 8, background: '#0e1a14', color: '#e8f6ff', border: '1px solid #4a7a5a', borderRadius: 6, fontFamily: 'Georgia, serif' }}>
            <option value="">— игрок —</option>
            {players.map(p => <option key={p.id} value={p.id}>#{p.id} {p.username}</option>)}
          </select>
          <input type="number" value={cryAmount} onChange={e => setCryAmount(Number(e.target.value))} style={{ padding: 8, width: 100, background: '#0e1a14', color: '#e8f6ff', border: '1px solid #4a7a5a', borderRadius: 6, fontFamily: 'Georgia, serif' }} />
          <button onClick={giveCrystals} disabled={loading} style={{ padding: '8px 16px', background: 'linear-gradient(180deg, #f5d76e, #b8860b)', color: '#1a1410', border: '1px solid #c9a227', borderRadius: 8, fontFamily: 'Georgia, serif', fontWeight: 700, cursor: 'pointer' }}>Выдать</button>
        </div>
      </div>

      <div style={{ background: 'rgba(30,22,16,0.92)', border: '2px solid #c9a227', borderRadius: 12, padding: 14 }}>
        <div style={{ fontSize: 15, color: '#e8c547', fontWeight: 700, marginBottom: 10 }}>📜 Игроки ({players.length})</div>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr style={{ color: '#a89878', borderBottom: '1px solid #4a3a26' }}>
                <th style={{ textAlign: 'left', padding: 6 }}>#</th>
                <th style={{ textAlign: 'left', padding: 6 }}>Имя</th>
                <th style={{ textAlign: 'left', padding: 6 }}>Роль</th>
                <th style={{ textAlign: 'left', padding: 6 }}>Раса</th>
                <th style={{ textAlign: 'right', padding: 6 }}>Кристаллы</th>
                <th style={{ textAlign: 'right', padding: 6 }}>Действия</th>
              </tr>
            </thead>
            <tbody>
              {players.map(p => (
                <tr key={p.id} style={{ borderBottom: '1px solid #2a2018', color: '#c8b898' }}>
                  <td style={{ padding: 6 }}>{p.id}</td>
                  <td style={{ padding: 6 }}>{p.username}</td>
                  <td style={{ padding: 6 }}>{p.role === 'admin' ? '👑 админ' : 'игрок'}</td>
                  <td style={{ padding: 6 }}>{p.race || '—'}</td>
                  <td style={{ padding: 6, textAlign: 'right' }}>{p.crystals}</td>
                  <td style={{ padding: 6, textAlign: 'right' }}>
                    <button onClick={() => resetRace(p.id, p.username)} disabled={loading} style={{ padding: '4px 10px', background: 'rgba(184,74,58,0.3)', border: '1px solid #b84a3a', borderRadius: 6, color: '#ffb0a0', fontFamily: 'Georgia, serif', fontSize: 11, cursor: 'pointer' }}>Сбросить расу</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

export default function App() {
  const [stage, setStage] = useState<'login' | 'world' | 'race' | 'game'>('login');
  const [token, setToken] = useState<string | null>(null);
  const [state, setState] = useState<State | null>(null);
  const [view, setView] = useState<'city' | 'map' | 'army' | 'admin' | 'region'>('city');
  const [buildMenu, setBuildMenu] = useState<{ cellNumber: number; localX: number; localY: number } | null>(null);
  const [selectedBuilding, setSelectedBuilding] = useState<BuildingKey | null>(null);
  const [zoom, setZoom] = useState(1);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const [territory, setTerritory] = useState<any>(null);
  const [territoryCells, setTerritoryCells] = useState<any[]>([]);
  const [settlements, setSettlements] = useState<any[]>([]);

  const loadTerritory = async () => {
    try {
      const t = localStorage.getItem('token');
      if (!t) return;
      const data = await api('/api/territory', 'GET', undefined, t);
      if (data.success) {
        setTerritory((prev: any) => (prev && JSON.stringify(prev) === JSON.stringify(data.territory) ? prev : data.territory));
        setTerritoryCells((prev: any[]) => (JSON.stringify(prev) === JSON.stringify(data.cells || []) ? prev : (data.cells || [])));
        setSettlements((prev: any[]) => (JSON.stringify(prev) === JSON.stringify(data.settlements || []) ? prev : (data.settlements || [])));
      }
    } catch (e) {
      console.warn('Не удалось загрузить территорию:', e);
    }
  };

  useEffect(() => {
    const saved = localStorage.getItem('token');
    if (saved) { setToken(saved); setStage('world'); }
  }, []);

  useEffect(() => {
    if (stage !== 'game' || !token) return;
    const load = async () => {
      try {
        const data = await api('/api/state', 'GET', undefined, token);
        setState((prev: State | null) => (prev && JSON.stringify(prev) === JSON.stringify(data) ? prev : data));
        if (!data.player.race) setStage('race');
      } catch (err: any) {
        setError(err.message);
        if (err.message.includes('токен')) {
          localStorage.removeItem('token');
          setToken(null);
          setStage('login');
        }
      }
    };
    load();
    loadTerritory();
    const interval = setInterval(load, 3000);
    return () => clearInterval(interval);
  }, [stage, token]);

  const handleLogin = (t: string) => { setToken(t); setStage('world'); };
  const handleRegister = (t: string) => { setToken(t); setStage('world'); };

  const handleWorldSelect = async (_worldId: number, _worldName: string) => {
    if (!token) { setStage('login'); return; }
    try {
      const data = await api('/api/state', 'GET', undefined, token);
      setState(data);
      if (data.player.race) setStage('game'); else setStage('race');
    } catch (err: any) { setError(err.message); setStage('race'); }
  };

  const handleRaceSelect = (_race: RaceKey) => { setStage('game'); };

  const handleUpgrade = async (type: BuildingKey) => {
    if (!token) return;
    setLoading(true);
    try {
      await api('/api/upgrade', 'POST', { type }, token);
      const data = await api('/api/state', 'GET', undefined, token);
      setState(data);
    } catch (err: any) { setError(err.message); }
    setLoading(false);
  };

  const handleBuild = async (type: BuildingKey, gridX: number, gridY: number) => {
    if (!token) return;
    setLoading(true); setError('');
    try {
      await api('/api/build', 'POST', { type, gridX, gridY }, token);
      const data = await api('/api/state', 'GET', undefined, token);
      setState(data);
      setBuildMenu(null);
      loadTerritory();
    } catch (err: any) { setError(err.message); }
    setLoading(false);
  };

  const handleRecruit = async (unitType: UnitKey) => {
    if (!token) return;
    setLoading(true);
    try {
      await api('/api/recruit', 'POST', { unitType }, token);
      const data = await api('/api/state', 'GET', undefined, token);
      setState(data);
    } catch (err: any) { setError(err.message); }
    setLoading(false);
  };

  const handleLogout = () => {
    localStorage.removeItem('token');
    setToken(null);
    setState(null);
    setTerritory(null);
    setTerritoryCells([]);
    setSettlements([]);
    setStage('login');
  };

  const zoomIn = () => setZoom(z => Math.min(1.4, +(z + 0.1).toFixed(2)));
  const zoomOut = () => setZoom(z => Math.max(1, +(z - 0.1).toFixed(2)));

  if (stage === 'login') return <LoginScreen onLogin={handleLogin} onRegister={handleRegister} />;
  if (stage === 'world') return <WorldSelectScreen onSelect={handleWorldSelect} onLogout={handleLogout} />;
  if (stage === 'race') return <RaceSelectScreen onSelect={handleRaceSelect} onLogout={handleLogout} />;

  if (!state) {
    return (
      <div style={{ position: 'fixed', inset: 0, background: '#120d08', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#e8c547', fontFamily: 'Georgia, serif', fontSize: 20 }}>Загрузка...</div>
    );
  }

  const { player, city, buildings, army, log } = state;
  const isAdmin = player.role === 'admin';

  const cityCells = territoryCells.filter(c => c.cell_type === 'city');
  const settlementCells = territoryCells.filter(c => c.cell_type === 'settlement');

  const myRegionIndex = territory
    ? Math.floor((territory.origin_x + 4000) / 1000) + Math.floor((territory.origin_y + 3000) / 1000) * 9
    : -1;

  return (
    <div style={{ position: 'relative', width: '100vw', height: '100vh', overflow: 'hidden', fontFamily: 'Georgia, "Times New Roman", serif', color: '#f0e6d2', background: '#1a1208' }}>

      {/* Верхняя панель */}
      <div style={{ position: 'relative', zIndex: 5, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '4px 12px', gap: 8, background: 'linear-gradient(180deg, #1a2a4a 0%, #0e1a30 60%, #0a1424 100%)', borderBottom: '2px solid #c9a227', boxShadow: '0 4px 16px rgba(0,0,0,0.6)', height: 44, boxSizing: 'border-box', overflow: 'hidden' }}>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', justifyContent: 'center', flex: 1 }}>
          {[
            { Icon: GoldIcon, value: city.gold, label: 'Золото' },
            { Icon: WoodIcon, value: city.wood, label: 'Дерево' },
            { Icon: StoneIcon, value: city.stone, label: 'Камень' },
            { Icon: FoodIcon, value: city.food, label: 'Еда' },
            { Icon: SteelIcon, value: city.steel || 0, label: 'Сталь' },
          ].map(({ Icon, value, label }) => (
            <div key={label} title={label} style={{ display: 'flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' }}>
              <Icon size={16} />
              <div style={{ fontSize: 12, fontWeight: 700, color: '#ffe07a', textShadow: '0 1px 3px rgba(0,0,0,0.9)' }}>{Math.floor(value)}</div>
            </div>
          ))}
          <div title="Население" style={{ display: 'flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' }}>
            <span style={{ fontSize: 14 }}>👥</span>
            <div style={{ fontSize: 12, fontWeight: 700, color: '#ffe07a', textShadow: '0 1px 3px rgba(0,0,0,0.9)' }}>{city.population}/{city.max_population}</div>
          </div>
        </div>

        <div title="Кристаллы" style={{ position: 'absolute', right: 12, display: 'flex', alignItems: 'center', gap: 4, background: 'linear-gradient(180deg, rgba(60,90,140,0.9) 0%, rgba(30,50,90,0.95) 100%)', border: '1px solid #ffe07a', borderRadius: 6, padding: '2px 6px', boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.2), 0 0 10px rgba(255,224,122,0.35)', whiteSpace: 'nowrap' }}>
          <span style={{ fontSize: 14 }}>💎</span>
          <div style={{ fontSize: 12, fontWeight: 700, color: '#ffe07a', textShadow: '0 1px 3px rgba(0,0,0,0.9)' }}>{player.crystals}</div>
        </div>
      </div>

      <div style={{ position: 'relative', zIndex: 2, height: 'calc(100vh - 44px)', display: 'flex' }}>
        <div style={{ flex: 1, position: 'relative', overflow: 'hidden' }}>

          {view === 'city' && (
            <div style={{ position: 'absolute', inset: 0, overflow: 'hidden', background: '#1a1208', userSelect: 'none' }}>
              <div style={{ position: 'absolute', inset: 0, transform: `scale(${zoom})`, transformOrigin: 'center center', transition: 'transform 0.2s ease' }}>
                <img src={cityBg} alt="Площадка города" draggable={false} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover', objectPosition: 'center', filter: 'brightness(0.95)', pointerEvents: 'none' }} />
                <img src={palaceImg} alt="Дворец правителя" draggable={false} style={{ position: 'absolute', left: '50%', top: '40%', transform: 'translateX(-50%)', width: '12%', height: 'auto', pointerEvents: 'none', filter: 'drop-shadow(0 10px 20px rgba(0,0,0,0.5))', zIndex: 2 }} />
              </div>
            </div>
          )}

          {view === 'map' && (
            <div style={{ position: 'absolute', inset: 0, overflowY: 'auto', padding: '16px 0 100px 0', background: 'radial-gradient(ellipse at center, #1a1410 0%, #0a0805 100%)', display: 'flex', flexDirection: 'column', alignItems: 'center' }}>

              <h2 style={{ fontSize: 22, color: '#e8c547', margin: '0 0 12px 0', textShadow: '0 2px 8px rgba(0,0,0,0.9)', letterSpacing: '0.08em' }}>⚔ Карта мира</h2>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(9, 1fr)', gap: 4, width: 'min(1180px, 96vw)', padding: 8, background: 'rgba(10,8,5,0.8)', border: '3px solid #c9a227', borderRadius: 10, boxShadow: '0 10px 50px rgba(0,0,0,0.9), inset 0 0 40px rgba(0,0,0,0.8)' }}>
                {Array.from({ length: 63 }, (_, i) => {
                  const regionNumber = i + 1;
                  const rx = (i % 9) * 1000 - 4000;
                  const ry = Math.floor(i / 9) * 1000 - 3000;
                  const isMine = i === myRegionIndex;

                  return (
                    <div
                      key={regionNumber}
                      title={`Регион ${regionNumber} (${rx}, ${ry})${isMine ? ' — твоя земля' : ''}`}
                      style={{ position: 'relative', aspectRatio: '1', background: isMine ? 'linear-gradient(135deg, #c9a227, #8a6d1a)' : 'linear-gradient(135deg, #3a3a2a, #1f1f14)', border: isMine ? '2px solid #ffe07a' : '1px solid #5a4a2a', borderRadius: 4, display: 'flex', alignItems: 'center', justifyContent: 'center', color: isMine ? '#1a1410' : '#8a7a5a', fontSize: 14, fontWeight: 700, cursor: 'pointer', transition: 'all 0.15s ease', textShadow: isMine ? 'none' : '0 1px 2px rgba(0,0,0,0.8)', overflow: 'hidden' }}
                      onMouseEnter={(e) => { const el = e.currentTarget as HTMLDivElement; el.style.transform = 'scale(1.05)'; el.style.zIndex = '10'; el.style.boxShadow = '0 0 20px rgba(232,197,71,0.7)'; }}
                      onMouseLeave={(e) => { const el = e.currentTarget as HTMLDivElement; el.style.transform = 'scale(1)'; el.style.zIndex = '1'; el.style.boxShadow = 'none'; }}
                      onClick={() => { if (isMine) setView('region'); }}
                    >
                      <div style={{ fontSize: 10, opacity: 0.6 }}>{regionNumber}</div>
                      {isMine && (<div style={{ position: 'absolute', bottom: 2, left: 0, right: 0, fontSize: 9, color: '#ffe07a', textAlign: 'center' }}>🏰</div>)}
                    </div>
                  );
                })}
              </div>

              <div style={{ marginTop: 16, fontSize: 12, color: '#a89878' }}>
                Твоя земля — {territory ? `регион ${myRegionIndex + 1} (${territory.origin_x}, ${territory.origin_y})` : 'ещё не создана'}
              </div>
            </div>
          )}

          {view === 'region' && (
            <div style={{ position: 'absolute', inset: 0, overflowY: 'auto', padding: '16px 0 100px 0', background: 'radial-gradient(ellipse at center, #2a1f14 0%, #0f0a05 100%)', display: 'flex', flexDirection: 'column', alignItems: 'center' }}>

              <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginBottom: 12 }}>
                <button onClick={() => setView('map')} style={{ padding: '6px 14px', background: 'rgba(20,14,8,0.9)', border: '2px solid #c9a227', borderRadius: 8, color: '#e8c547', fontFamily: 'Georgia, serif', fontSize: 13, cursor: 'pointer' }}>← Назад к карте</button>
                <h2 style={{ fontSize: 22, color: '#e8c547', margin: 0, textShadow: '0 2px 8px rgba(0,0,0,0.9)', letterSpacing: '0.05em' }}>🏰 Регион {myRegionIndex + 1}</h2>
              </div>

              {!territory && (<div style={{ color: '#a89878', fontSize: 14, marginTop: 40 }}>Территория ещё не создана.</div>)}

              {territory && (
                <>
                  <div style={{ fontSize: 12, color: '#c8b898', marginBottom: 16, textAlign: 'center' }}>
                    Раса: <b style={{ color: '#e8c547' }}>{territory.race}</b> ·
                    Ячеек: <b style={{ color: '#e8c547' }}>{territoryCells.length}</b> ·
                    Поселений: <b style={{ color: '#e8c547' }}>{settlements.length}</b>
                  </div>

                  {/* ГОРОД — 35 ГЕКСОВ */}
                  <div style={{ background: 'rgba(20,14,8,0.75)', border: '2px solid #c9a227', borderRadius: 14, padding: 16, boxShadow: '0 10px 40px rgba(0,0,0,0.8)' }}>
                    <div style={{ fontSize: 14, color: '#e8c547', fontWeight: 700, marginBottom: 10, textAlign: 'center', letterSpacing: '0.1em' }}>🏰 Центральный город</div>
                    <div style={{ position: 'relative', width: 380, height: 360, margin: '0 auto' }}>
                      {cityCells.map((cell) => {
                        const relX = cell.local_x - territory.origin_x;
                        const relY = cell.local_y - territory.origin_y;
                        const HEX_W = 56, HEX_H = 64, CELL_SIZE = 62;
                        const screenX = 190 + relX * HEX_W + (relY % 2 === 0 ? 0 : HEX_W / 2);
                        const screenY = 180 + relY * HEX_H;
                        const hasBuilding = !!cell.building_id;
                        return (
                          <div
                            key={cell.id}
                            title={`Ячейка #${cell.cell_number} (${cell.local_x}, ${cell.local_y})`}
                            style={{
                              position: 'absolute', left: screenX - CELL_SIZE / 2, top: screenY - CELL_SIZE / 2,
                              width: CELL_SIZE, height: CELL_SIZE,
                              clipPath: 'polygon(50% 0%, 100% 25%, 100% 75%, 50% 100%, 0% 75%, 0% 25%)',
                              background: hasBuilding ? 'linear-gradient(135deg, #c9a227, #8a6d1a)' : 'linear-gradient(135deg, #3a2a18, #1f1408)',
                              border: hasBuilding ? '3px solid #ffe07a' : '2px solid #6a5028',
                              display: 'flex', alignItems: 'center', justifyContent: 'center',
                              color: hasBuilding ? '#fff' : '#a89878', fontSize: 14, fontWeight: 700,
                              cursor: 'pointer', transition: 'all 0.15s ease', boxSizing: 'border-box',
                              textShadow: '0 2px 4px rgba(0,0,0,0.9)',
                            }}
                            onMouseEnter={(e) => { const el = e.currentTarget as HTMLDivElement; el.style.background = 'linear-gradient(135deg, #e8c547, #c9a227)'; el.style.color = '#1a1410'; el.style.transform = 'scale(1.1)'; el.style.zIndex = '10'; }}
                            onMouseLeave={(e) => { const el = e.currentTarget as HTMLDivElement; el.style.background = hasBuilding ? 'linear-gradient(135deg, #c9a227, #8a6d1a)' : 'linear-gradient(135deg, #3a2a18, #1f1408)'; el.style.color = hasBuilding ? '#fff' : '#a89878'; el.style.transform = 'scale(1)'; el.style.zIndex = '1'; }}
                            onClick={() => setBuildMenu({ cellNumber: cell.cell_number, localX: cell.local_x, localY: cell.local_y })}
                          >
                            {cell.cell_number}
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* 4 ПОСЕЛЕНИЯ — ГЕКСЫ */}
                  {settlements.length > 0 && (
                    <div style={{ background: 'rgba(20,14,8,0.75)', border: '2px solid #6ba368', borderRadius: 14, padding: 16, marginTop: 16, boxShadow: '0 10px 40px rgba(0,0,0,0.8)' }}>
                      <div style={{ fontSize: 14, color: '#8fd18f', fontWeight: 700, marginBottom: 12, textAlign: 'center', letterSpacing: '0.1em' }}>🏘 Поселения ({settlements.length})</div>
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 16 }}>
                        {settlements.map((s) => {
                          const sCells = settlementCells.filter(c => c.settlement_id === s.id);
                          return (
                            <div key={s.id} style={{ background: 'rgba(0,0,0,0.5)', borderRadius: 12, padding: 10, border: '1px solid #4a7a5a' }}>
                              <div style={{ fontSize: 12, color: '#8fd18f', fontWeight: 700, marginBottom: 4 }}>{s.name}</div>
                              <div style={{ fontSize: 10, color: '#a89878', marginBottom: 8 }}>🍖 {s.food} · ⚔ {s.steel} · 🪨 {s.stone}</div>
                              <div style={{ position: 'relative', width: 200, height: 200, margin: '0 auto' }}>
                                {sCells.map((cell) => {
                                  const relX = cell.local_x - s.x;
                                  const relY = cell.local_y - s.y;
                                  const HEX_W = 50, HEX_H = 58, CELL_SIZE = 56;
                                  const screenX = 100 + relX * HEX_W + (relY % 2 === 0 ? 0 : HEX_W / 2);
                                  const screenY = 100 + relY * HEX_H;
                                  const hasBuilding = !!cell.building_id;
                                  return (
                                    <div
                                      key={cell.id}
                                      title={`Ячейка #${cell.cell_number}`}
                                      style={{
                                        position: 'absolute', left: screenX - CELL_SIZE / 2, top: screenY - CELL_SIZE / 2,
                                        width: CELL_SIZE, height: CELL_SIZE,
                                        clipPath: 'polygon(50% 0%, 100% 25%, 100% 75%, 50% 100%, 0% 75%, 0% 25%)',
                                        background: hasBuilding ? 'linear-gradient(135deg, #c9a227, #8a6d1a)' : 'linear-gradient(135deg, #2a5a3a, #143020)',
                                        border: hasBuilding ? '3px solid #ffe07a' : '2px solid #4a7a5a',
                                        display: 'flex', alignItems: 'center', justifyContent: 'center',
                                        color: hasBuilding ? '#fff' : '#8fd18f', fontSize: 12, fontWeight: 700,
                                        cursor: 'pointer', transition: 'all 0.15s ease', boxSizing: 'border-box',
                                      }}
                                      onMouseEnter={(e) => { const el = e.currentTarget as HTMLDivElement; el.style.background = 'linear-gradient(135deg, #e8c547, #c9a227)'; el.style.color = '#1a1410'; el.style.transform = 'scale(1.1)'; el.style.zIndex = '10'; }}
                                      onMouseLeave={(e) => { const el = e.currentTarget as HTMLDivElement; el.style.background = hasBuilding ? 'linear-gradient(135deg, #c9a227, #8a6d1a)' : 'linear-gradient(135deg, #2a5a3a, #143020)'; el.style.color = hasBuilding ? '#fff' : '#8fd18f'; el.style.transform = 'scale(1)'; el.style.zIndex = '1'; }}
                                      onClick={() => setBuildMenu({ cellNumber: cell.cell_number, localX: cell.local_x, localY: cell.local_y })}
                                    >
                                      {cell.cell_number}
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {view === 'army' && (
            <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: 20, gap: 16, overflowY: 'auto' }}>
              <h2 style={{ fontSize: 24, color: '#e8c547', textShadow: '0 2px 8px rgba(0,0,0,0.9)' }}>Армия</h2>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12, maxWidth: 800, width: '100%' }}>
                {army.map(a => {
                  const info = UNIT_NAMES[a.unit_type];
                  return (
                    <div key={a.id} style={{ background: 'rgba(30,22,16,0.92)', border: '2px solid #c9a227', borderRadius: 12, padding: 14 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}>
                        <div style={{ fontSize: 28 }}>{info.icon}</div>
                        <div>
                          <div style={{ fontSize: 15, color: '#e8c547', fontWeight: 700 }}>{info.name}</div>
                          <div style={{ fontSize: 12, color: '#a89878' }}>В строю: {a.count}</div>
                        </div>
                      </div>
                      <button onClick={() => handleRecruit(a.unit_type)} disabled={loading} style={{ width: '100%', padding: '8px 0', background: 'linear-gradient(180deg, #f5d76e, #b8860b)', color: '#1a1410', border: '1px solid #c9a227', borderRadius: 8, fontFamily: 'Georgia, serif', fontWeight: 700, cursor: 'pointer', fontSize: 13 }}>Нанять</button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {view === 'admin' && isAdmin && token && (<AdminPanel token={token} />)}
        </div>

        {view !== 'city' && (
          <div style={{ width: 260, background: 'rgba(20,14,8,0.9)', borderLeft: '2px solid #c9a227', padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ fontSize: 12, letterSpacing: '0.25em', color: '#a89878' }}>📜 СОБЫТИЯ</div>
            <div style={{ flex: 1, overflowY: 'auto', background: '#0d0804', borderRadius: 8, padding: 8, fontSize: 11, lineHeight: 1.5, fontFamily: 'monospace' }}>
              {log.length === 0 && <div style={{ color: '#5a4a3a' }}>Пока пусто...</div>}
              {log.map((entry) => (<div key={entry.id} style={{ color: '#c8b898', marginBottom: 3 }}>{entry.message}</div>))}
            </div>
          </div>
        )}
      </div>

      {view === 'city' && (
        <div style={{ position: 'absolute', right: 20, bottom: 80, zIndex: 12, display: 'flex', alignItems: 'center', gap: 6, background: 'rgba(20,14,8,0.9)', border: '2px solid #c9a227', borderRadius: 10, padding: '4px 8px', boxShadow: '0 4px 16px rgba(0,0,0,0.6)' }}>
          <button onClick={zoomOut} style={{ background: 'transparent', border: 'none', color: '#e8c547', fontSize: 20, cursor: 'pointer', padding: '0 6px', lineHeight: 1 }} title="Уменьшить">−</button>
          <div style={{ minWidth: 44, textAlign: 'center', color: '#e8c547', fontSize: 13, fontWeight: 700 }}>{Math.round(zoom * 100)}%</div>
          <button onClick={zoomIn} style={{ background: 'transparent', border: 'none', color: '#e8c547', fontSize: 20, cursor: 'pointer', padding: '0 6px', lineHeight: 1 }} title="Увеличить">+</button>
        </div>
      )}

      <BottomMenu
        active={(view === 'region' ? 'map' : view) as TabKey}
        onChange={(tab) => {
          if (tab === 'city' || tab === 'map' || tab === 'army') setView(tab);
          else if (tab === 'ratings' && isAdmin) setView('admin');
          else console.log('Раздел в разработке:', tab);
        }}
        onLogout={handleLogout}
      />

      {selectedBuilding && (() => {
        const b = buildings.find(x => x.type === selectedBuilding);
        const info = BUILDING_NAMES[selectedBuilding];
        if (!b) return null;
        return (
          <div onClick={() => setSelectedBuilding(null)} style={{ position: 'absolute', inset: 0, zIndex: 30, background: 'rgba(0,0,0,0.75)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <div onClick={e => e.stopPropagation()} style={{ width: 'min(440px, 92vw)', background: 'linear-gradient(160deg, #2a1f14, #1e1610)', border: '3px solid #c9a227', borderRadius: 14, padding: 20, boxShadow: '0 20px 60px rgba(0,0,0,0.85)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}>
                <BuildingIcon type={selectedBuilding} size={32} />
                <div style={{ fontSize: 20, color: '#e8c547', fontWeight: 700 }}>{info.name}</div>
              </div>
              <div style={{ fontSize: 13, color: '#a89878', marginBottom: 12 }}>Уровень {b.level}</div>
              <div style={{ fontSize: 13, color: '#c8b898', marginBottom: 12 }}>{info.desc}</div>
              {error && <div style={{ color: '#ffb0a0', fontSize: 12, marginBottom: 8 }}>{error}</div>}
              <button onClick={() => { handleUpgrade(selectedBuilding); }} disabled={loading} style={{ width: '100%', padding: '10px 0', background: 'linear-gradient(180deg, #f5d76e, #b8860b)', color: '#1a1410', border: '1px solid #c9a227', borderRadius: 8, fontFamily: 'Georgia, serif', fontWeight: 700, cursor: 'pointer', fontSize: 14, marginBottom: 8 }}>УЛУЧШИТЬ</button>
              <button onClick={() => setSelectedBuilding(null)} style={{ width: '100%', padding: '8px 0', background: 'transparent', color: '#a89878', border: '1px solid #4a3a26', borderRadius: 8, fontFamily: 'Georgia, serif', fontSize: 13, cursor: 'pointer' }}>Закрыть</button>
            </div>
          </div>
        );
      })()}

      {buildMenu && (() => {
        return (
          <div onClick={() => setBuildMenu(null)} style={{ position: 'absolute', inset: 0, zIndex: 30, background: 'rgba(0,0,0,0.75)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <div onClick={e => e.stopPropagation()} style={{ width: 'min(520px, 92vw)', maxHeight: '80vh', overflowY: 'auto', background: 'linear-gradient(160deg, #2a1f14, #1e1610)', border: '3px solid #c9a227', borderRadius: 14, padding: 20, boxShadow: '0 20px 60px rgba(0,0,0,0.85)' }}>
              <div style={{ fontSize: 18, color: '#e8c547', fontWeight: 700, marginBottom: 10, textAlign: 'center' }}>
                Что построить на ячейке #{buildMenu.cellNumber}?
              </div>
              {error && <div style={{ color: '#ffb0a0', fontSize: 12, marginBottom: 8, textAlign: 'center' }}>{error}</div>}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {(Object.keys(BUILDING_NAMES) as BuildingKey[]).filter(k => k !== 'townhall').map(k => {
                  const info = BUILDING_NAMES[k];
                  return (
                    <button key={k} disabled={loading} onClick={() => handleBuild(k, buildMenu.localX, buildMenu.localY)} style={{ padding: '10px 14px', background: 'rgba(30,22,16,0.9)', border: '2px solid #c9a227', borderRadius: 10, color: '#f0e6d2', fontFamily: 'Georgia, serif', textAlign: 'left', cursor: loading ? 'not-allowed' : 'pointer', display: 'flex', alignItems: 'center', gap: 10 }}>
                      <BuildingIcon type={k} size={28} />
                      <div style={{ flex: 1 }}>
                        <div style={{ fontSize: 14, fontWeight: 700, color: '#e8c547' }}>{info.name}</div>
                        <div style={{ fontSize: 11, color: '#a89878' }}>{info.desc}</div>
                        <div style={{ fontSize: 11, color: '#7ec8e3', marginTop: 2 }}>Цена: {Object.entries(info.cost).map(([r, v]) => `${RESOURCE_NAMES[r] || r} ${v}`).join(', ')}</div>
                      </div>
                    </button>
                  );
                })}
              </div>
              <button onClick={() => setBuildMenu(null)} style={{ marginTop: 12, width: '100%', padding: '8px 0', background: 'transparent', color: '#a89878', border: '1px solid #4a3a26', borderRadius: 8, fontFamily: 'Georgia, serif', fontSize: 13, cursor: 'pointer' }}>Отмена</button>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
