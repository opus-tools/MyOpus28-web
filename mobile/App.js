import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator, Alert, FlatList, KeyboardAvoidingView, Platform, RefreshControl,
  ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { NavigationContainer, DarkTheme, useFocusEffect } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import * as SecureStore from 'expo-secure-store';
import * as LocalAuthentication from 'expo-local-authentication';

/* ───────────── config & theme ───────────── */
// Android emulator reaches your machine at 10.0.2.2, iOS simulator at localhost, a phone at your LAN IP.
const API_URL = process.env.EXPO_PUBLIC_API_URL || 'http://localhost:8080';
const TOKEN_KEY = 'hicore.token';
const IS_WEB = Platform.OS === 'web';
// Demo helpers (test funds button) show in dev builds, or in any build made with EXPO_PUBLIC_DEMO=1 against a mock server.
const SHOW_DEMO = __DEV__ || process.env.EXPO_PUBLIC_DEMO === '1';

// Storage: secure keychain on phones, localStorage on the web (swallows errors, e.g. private browsing).
const kv = {
  async get(k) { try { return IS_WEB ? window.localStorage.getItem(k) : await SecureStore.getItemAsync(k); } catch { return null; } },
  async set(k, v) { try { if (IS_WEB) window.localStorage.setItem(k, v); else await SecureStore.setItemAsync(k, v); } catch {} },
  async del(k) { try { if (IS_WEB) window.localStorage.removeItem(k); else await SecureStore.deleteItemAsync(k); } catch {} },
};
// Alert.alert does nothing on the web, so use the browser dialogs there.
const tell = (title, msg) => (IS_WEB ? window.alert(`${title}\n\n${msg}`) : Alert.alert(title, msg));
const ask = (title, msg, okLabel, onOk) => {
  if (IS_WEB) { if (window.confirm(`${title}\n\n${msg}`)) onOk(); return; }
  Alert.alert(title, msg, [{ text: 'Cancel', style: 'cancel' }, { text: okLabel, style: 'destructive', onPress: onOk }]);
};

const C = {
  bg: '#12152B', surface: '#1B1F3D', line: '#2C3160', text: '#ECEFF8', muted: '#8A90B8',
  gold: '#F2B544', goldInk: '#2A1D00', ok: '#54D2A0', bad: '#FF6B6B', warn: '#F2B544',
};
const navTheme = { ...DarkTheme, colors: { ...DarkTheme.colors, background: C.bg, card: C.bg, text: C.text, border: C.line, primary: C.gold } };

const STATUS = {
  QUOTED: { label: 'Waiting for confirmation', color: C.muted },
  SELLING: { label: 'Selling on Hata', color: C.warn },
  SOLD: { label: 'Paying merchant', color: C.warn },
  PAYOUT_PENDING: { label: 'Awaiting Touch \u2019n Go', color: C.warn },
  PAID: { label: 'Paid', color: C.ok },
  FAILED: { label: 'Not completed. Your crypto is still in your Hata account', color: C.bad },
  NOT_PAID: { label: 'Sold, but not paid out. Your ringgit is still in your Hata account', color: C.bad },
  EXPIRED: { label: 'Quote expired', color: C.muted },
};
const TERMINAL = ['PAID', 'FAILED', 'NOT_PAID', 'EXPIRED'];

const ERRORS = {
  invalid_credentials: 'Email or password is incorrect.',
  email_taken: 'An account with this email already exists.',
  invalid_password: 'Use a password of at least 10 characters.',
  invalid_email: 'Enter a valid email address.',
  invalid_amount: 'Enter an amount like 12.50.',
  amount_out_of_range: 'That amount is outside the allowed range.',
  invalid_recipient: 'Enter a Touch \u2019n Go phone number or merchant ID.',
  insufficient_balance: 'Not enough of that crypto in your Hata account for this payment.',
  hata_not_linked: 'Link your Hata account first (Hata tab).',
  invalid_code: 'Enter the authorisation code from Hata.',
  payment_in_progress: 'Wait for your current payment to finish first.',
  quote_expired: 'The quote expired. Get a new one.',
  rate_limited: 'Too many attempts. Wait a minute and try again.',
  network: 'Cannot reach the server. Check your connection.',
};

/* ───────────── API client & auth ───────────── */
class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const friendly = (e) => ERRORS[e.code] || e.message || 'Something went wrong.';

async function request(token, path, { method = 'GET', body } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  try {
    const res = await fetch(API_URL + path, {
      method, signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, json?.error?.code, json?.error?.message);
    return json;
  } catch (e) {
    if (e instanceof ApiError) throw e;
    throw new ApiError(0, 'network', 'network');
  } finally {
    clearTimeout(timer);
  }
}

const AuthContext = createContext(null);
const useAuth = () => useContext(AuthContext);

function AuthProvider({ children }) {
  const [token, setToken] = useState(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    kv.get(TOKEN_KEY).then(setToken).finally(() => setReady(true));
  }, []);
  const signIn = useCallback(async (t) => { await kv.set(TOKEN_KEY, t); setToken(t); }, []);
  const signOut = useCallback(async () => { await kv.del(TOKEN_KEY); setToken(null); }, []);
  const api = useCallback(async (path, opts) => {
    try { return await request(token, path, opts); }
    catch (e) { if (e.status === 401 && token) signOut(); throw e; }
  }, [token, signOut]);

  const value = useMemo(() => ({ token, ready, signIn, signOut, api }), [token, ready, signIn, signOut, api]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

/* ───────────── shared UI ───────────── */
const Screen = ({ children, scroll = true, refreshControl }) => (
  <SafeAreaView style={s.screen} edges={['left', 'right']}>
    {scroll ? <ScrollView contentContainerStyle={s.pad} refreshControl={refreshControl} keyboardShouldPersistTaps="handled">{children}</ScrollView>
      : <View style={s.pad}>{children}</View>}
  </SafeAreaView>
);
const Btn = ({ title, onPress, loading, disabled, tone = 'primary' }) => (
  <TouchableOpacity
    accessibilityRole="button" onPress={onPress} disabled={disabled || loading} activeOpacity={0.8}
    style={[s.btn, tone === 'ghost' && s.btnGhost, (disabled || loading) && { opacity: 0.5 }]}
  >
    {loading ? <ActivityIndicator color={tone === 'ghost' ? C.text : C.goldInk} />
      : <Text style={[s.btnText, tone === 'ghost' && { color: C.text }]}>{title}</Text>}
  </TouchableOpacity>
);
const Field = ({ label, ...props }) => (
  <View style={{ marginBottom: 14 }}>
    <Text style={s.label}>{label}</Text>
    <TextInput placeholderTextColor={C.muted} style={s.input} autoCapitalize="none" autoCorrect={false} {...props} />
  </View>
);
const Row = ({ k, v, strong }) => (
  <View style={s.row}><Text style={s.muted}>{k}</Text><Text style={[s.value, strong && { fontWeight: '700' }]}>{v}</Text></View>
);
const Err = ({ text }) => (text ? <Text style={s.err} accessibilityLiveRegion="polite">{text}</Text> : null);
const money = (v) => `RM ${Number(v).toLocaleString('en-MY', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const coin = (v) => String(Number(v)); // drops trailing zeros

/* ───────────── screens ───────────── */
function AuthScreen() {
  const { signIn } = useAuth();
  const [mode, setMode] = useState('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async () => {
    setBusy(true); setError('');
    try {
      const r = await request(null, `/v1/auth/${mode === 'login' ? 'login' : 'register'}`, { method: 'POST', body: { email, password } });
      await signIn(r.token);
    } catch (e) { setError(friendly(e)); } finally { setBusy(false); }
  };
  return (
    <SafeAreaView style={s.screen}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={[s.pad, { justifyContent: 'center', flex: 1 }]}>
        <Text style={s.brand}>Hicore Opus28</Text>
        <Text style={[s.muted, { marginBottom: 28 }]}>Spend crypto where Touch {'\u2019'}n Go is accepted.</Text>
        <Field label="Email" value={email} onChangeText={setEmail} keyboardType="email-address" textContentType="emailAddress" />
        <Field label="Password" value={password} onChangeText={setPassword} secureTextEntry textContentType="password" />
        <Err text={error} />
        <Btn title={mode === 'login' ? 'Log in' : 'Create account'} onPress={submit} loading={busy} disabled={!email || !password} />
        <TouchableOpacity onPress={() => { setMode(mode === 'login' ? 'register' : 'login'); setError(''); }} style={{ marginTop: 18 }}>
          <Text style={[s.muted, { textAlign: 'center' }]}>{mode === 'login' ? 'New here? Create an account' : 'Have an account? Log in'}</Text>
        </TouchableOpacity>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

function HomeScreen({ navigation }) {
  const { api } = useAuth();
  const [me, setMe] = useState(null);
  const [recent, setRecent] = useState([]);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const [m, p] = await Promise.all([api('/v1/me'), api('/v1/payments?limit=5')]);
      setMe(m); setRecent(p.payments); setError('');
    } catch (e) { setError(friendly(e)); }
  }, [api]);
  useFocusEffect(useCallback(() => { load(); }, [load]));

  const linked = !!(me && me.hata && me.hata.linked);
  const bal = me && me.balances;
  const held = bal ? me.assets.filter((a) => Number(bal[a]) > 0) : [];
  return (
    <Screen refreshControl={<RefreshControl refreshing={refreshing} tintColor={C.gold}
      onRefresh={async () => { setRefreshing(true); await load(); setRefreshing(false); }} />}>
      <Err text={error} />
      {me && !linked ? (
        <View style={s.card}>
          <Text style={s.h2}>Link your Hata account</Text>
          <Text style={[s.muted, { marginBottom: 14 }]}>
            Your crypto and ringgit stay in your own Hata account. Hicore Opus28 never holds them; it only sends the sales and payments you approve.
          </Text>
          <Btn title="Link Hata account" onPress={() => navigation.navigate('Hata')} />
        </View>
      ) : (
        <>
          <Text style={s.label}>Ringgit in your Hata account</Text>
          <Text style={s.big}>{bal ? money(bal.MYR) : '\u2026'}</Text>
          <View style={s.card}>
            <Text style={s.h2}>Crypto available to spend</Text>
            {!me ? <ActivityIndicator color={C.gold} /> : held.length === 0
              ? <Text style={s.muted}>{bal ? 'No crypto found in your Hata account.' : 'Balances are unavailable right now.'}</Text>
              : held.map((a) => <Row key={a} k={a} v={coin(bal[a])} />)}
          </View>
          <Btn title="Pay with crypto" onPress={() => navigation.navigate('Pay')} />
        </>
      )}
      <Text style={[s.h2, { marginTop: 26 }]}>Recent payments</Text>
      {recent.length === 0 ? <Text style={s.muted}>Your payments will appear here.</Text>
        : recent.map((p) => <PaymentRow key={p.id} p={p} onPress={() => navigation.navigate('Receipt', { payment: p })} />)}
    </Screen>
  );
}

const PaymentRow = ({ p, onPress }) => (
  <TouchableOpacity onPress={onPress} style={s.payRow}>
    <View style={{ flex: 1 }}>
      <Text style={s.value}>{money(p.myrAmount)} to {p.recipient}</Text>
      <Text style={[s.small, { color: (STATUS[p.status] || {}).color }]}>{(STATUS[p.status] || {}).label || p.status}</Text>
    </View>
    <Text style={s.muted}>{coin(p.cryptoAmount)} {p.asset}</Text>
  </TouchableOpacity>
);

function PayScreen({ navigation }) {
  const { api } = useAuth();
  const [assets, setAssets] = useState(['USDT', 'USDC', 'BTC', 'ETH', 'SOL']);
  const [asset, setAsset] = useState('USDT');
  const [amount, setAmount] = useState('');
  const [recipient, setRecipient] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => { api('/v1/me').then((m) => setAssets(m.assets)).catch(() => {}); }, [api]);

  const getQuote = async () => {
    setBusy(true); setError('');
    try {
      const quote = await api('/v1/quotes', { method: 'POST', body: { asset, myrAmount: Number(amount).toFixed(2), recipient: recipient.trim(), note: note.trim() || undefined } });
      navigation.navigate('Confirm', { quote });
    } catch (e) { setError(friendly(e)); } finally { setBusy(false); }
  };
  const valid = Number(amount) > 0 && recipient.trim().length >= 4;
  return (
    <Screen>
      <Text style={s.h2}>Pay from</Text>
      <View style={s.chips}>
        {assets.map((a) => (
          <TouchableOpacity key={a} onPress={() => setAsset(a)} style={[s.chip, asset === a && s.chipOn]}>
            <Text style={[s.chipText, asset === a && { color: C.goldInk }]}>{a}</Text>
          </TouchableOpacity>
        ))}
      </View>
      <Field label="Amount (MYR)" value={amount} onChangeText={setAmount} keyboardType="decimal-pad" placeholder="25.00" />
      <Field label="Touch 'n Go number or merchant ID" value={recipient} onChangeText={setRecipient} placeholder="+60123456789" />
      <Field label="Note (optional)" value={note} onChangeText={setNote} maxLength={140} />
      <Err text={error} />
      <Btn title="Get quote" onPress={getQuote} loading={busy} disabled={!valid} />
    </Screen>
  );
}

function ConfirmScreen({ route, navigation }) {
  const { api } = useAuth();
  const { quote } = route.params;
  const [left, setLeft] = useState(Math.max(0, Math.ceil((quote.expiresAt - Date.now()) / 1000)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const t = setInterval(() => setLeft(Math.max(0, Math.ceil((quote.expiresAt - Date.now()) / 1000))), 500);
    return () => clearInterval(t);
  }, [quote.expiresAt]);

  const confirm = async () => {
    setError('');
    const hw = !IS_WEB && (await LocalAuthentication.hasHardwareAsync());
    const enrolled = hw && (await LocalAuthentication.isEnrolledAsync());
    if (enrolled) {
      const auth = await LocalAuthentication.authenticateAsync({ promptMessage: `Authorise ${money(quote.totalMyr)}` });
      if (!auth.success) return;
    }
    setBusy(true);
    try {
      const payment = await api(`/v1/payments/${quote.id}/confirm`, { method: 'POST' });
      navigation.replace('Receipt', { payment });
    } catch (e) {
      setError(friendly(e));
      if (e.code === 'quote_expired') setLeft(0);
    } finally { setBusy(false); }
  };

  return (
    <Screen>
      <View style={s.card}>
        <Row k="Merchant" v={quote.recipient} />
        <Row k="Amount" v={money(quote.myrAmount)} />
        <Row k="Service fee" v={money(quote.feeMyr)} />
        <Row k="Total" v={money(quote.totalMyr)} strong />
        <View style={s.divider} />
        <Row k="You sell (up to)" v={`${coin(quote.cryptoAmount)} ${quote.asset}`} strong />
        <Text style={[s.small, { marginTop: 8 }]}>
          Sized at the lowest acceptable rate, including the exchange fee. If the market pays more, the difference stays in your Hata account.
        </Text>
      </View>
      <Text style={[s.small, { textAlign: 'center', marginBottom: 12, color: left < 6 ? C.bad : C.muted }]}>
        {left > 0 ? `Quote valid for ${left}s` : 'Quote expired'}
      </Text>
      <Err text={error} />
      {left > 0 ? <Btn title={`Pay ${money(quote.totalMyr)}`} onPress={confirm} loading={busy} />
        : <Btn title="Get a new quote" tone="ghost" onPress={() => navigation.goBack()} />}
    </Screen>
  );
}

function ReceiptScreen({ route, navigation }) {
  const { api } = useAuth();
  const [p, setP] = useState(route.params.payment);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    let tries = 0;
    const t = setInterval(async () => {
      if (!alive.current || TERMINAL.includes(p.status) || ++tries > 20) return clearInterval(t);
      try { const next = await api(`/v1/payments/${p.id}`); if (alive.current) setP(next); } catch {}
    }, 2500);
    return () => { alive.current = false; clearInterval(t); };
  }, [api, p.id, p.status]);

  const st = STATUS[p.status] || { label: p.status, color: C.muted };
  return (
    <Screen>
      <View style={s.card}>
        <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 14 }}>
          {!TERMINAL.includes(p.status) && <ActivityIndicator color={C.gold} style={{ marginRight: 10 }} />}
          <Text style={[s.h2, { color: st.color, marginBottom: 0 }]}>{st.label}</Text>
        </View>
        <Row k="Amount" v={money(p.myrAmount)} strong />
        <Row k="To" v={p.recipient} />
        <Row k="Crypto used" v={`${coin(p.cryptoAmount)} ${p.asset}`} />
        <Row k="Fee" v={money(p.feeMyr)} />
        <Row k="Reference" v={p.id.slice(0, 8)} />
        {p.failReason ? <Row k="Reason" v={p.failReason} /> : null}
      </View>
      <Btn title="Done" onPress={() => navigation.popToTop()} />
    </Screen>
  );
}

function HataScreen() {
  const { api } = useAuth();
  const [me, setMe] = useState(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try { setMe(await api('/v1/me')); setError(''); } catch (e) { setError(friendly(e)); }
  }, [api]);
  useFocusEffect(useCallback(() => { load(); }, [load]));

  // In production this code comes from Hata's authorisation page (an OAuth-style redirect).
  const link = async () => {
    setBusy(true); setError('');
    try { await api('/v1/hata/link', { method: 'POST', body: { authCode: code.trim() } }); setCode(''); await load(); }
    catch (e) { setError(friendly(e)); } finally { setBusy(false); }
  };
  const unlink = () => ask(
    'Unlink Hata account?', 'You will not be able to pay until you link it again. Your funds are not affected.', 'Unlink',
    async () => { try { await api('/v1/hata/unlink', { method: 'POST' }); await load(); } catch (e) { setError(friendly(e)); } },
  );
  const fund = async () => {
    try { await api('/v1/dev/mock-fund', { method: 'POST', body: { asset: 'USDT', amount: '100' } }); tell('Test funds added', '100 USDT in the mock Hata account.'); }
    catch (e) { tell('Unavailable', 'This only works against a mock-mode server.'); }
  };

  const linked = !!(me && me.hata && me.hata.linked);
  return (
    <Screen>
      <Text style={s.h2}>Hata account</Text>
      <Err text={error} />
      <View style={s.card}>
        <Text style={[s.value, { fontWeight: '700' }]}>{!me ? '\u2026' : linked ? 'Linked' : 'Not linked'}</Text>
        <Text style={[s.small, { marginTop: 8 }]}>
          Your crypto and ringgit stay in your own Hata account. Hicore Opus28 never holds them. It sends only the sales and payments you approve, and you can unlink at any time.
        </Text>
      </View>
      {me && !linked ? (
        <>
          <Field label="Hata authorisation code" value={code} onChangeText={setCode} />
          <Btn title="Link Hata account" onPress={link} loading={busy} disabled={code.trim().length < 4} />
        </>
      ) : me ? <Btn title="Unlink Hata account" tone="ghost" onPress={unlink} /> : null}
      {SHOW_DEMO && linked ? <View style={{ marginTop: 12 }}><Btn title="Add 100 test USDT (mock server)" tone="ghost" onPress={fund} /></View> : null}
    </Screen>
  );
}

function HistoryScreen({ navigation }) {
  const { api } = useAuth();
  const [items, setItems] = useState(null);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try { setItems((await api('/v1/payments?limit=50')).payments); setError(''); } catch (e) { setError(friendly(e)); }
  }, [api]);
  useFocusEffect(useCallback(() => { load(); }, [load]));
  return (
    <SafeAreaView style={s.screen} edges={['left', 'right']}>
      <FlatList
        data={items || []} keyExtractor={(p) => p.id} contentContainerStyle={s.pad}
        refreshing={false} onRefresh={load}
        ListHeaderComponent={<Err text={error} />}
        ListEmptyComponent={items ? <Text style={s.muted}>No payments yet.</Text> : <ActivityIndicator color={C.gold} />}
        renderItem={({ item }) => <PaymentRow p={item} onPress={() => navigation.navigate('Receipt', { payment: item })} />}
      />
    </SafeAreaView>
  );
}

function SettingsScreen() {
  const { api, signOut } = useAuth();
  const [email, setEmail] = useState('');
  useEffect(() => { api('/v1/me').then((m) => setEmail(m.user.email)).catch(() => {}); }, [api]);
  return (
    <Screen>
      <View style={s.card}>
        <Row k="Account" v={email || '\u2026'} />
        <Row k="Server" v={API_URL.replace(/^https?:\/\//, '')} />
      </View>
      <Btn title="Log out" tone="ghost" onPress={signOut} />
    </Screen>
  );
}

/* ───────────── navigation ───────────── */
const Stack = createNativeStackNavigator();
const Tabs = createBottomTabNavigator();
const ICONS = { Home: 'home', Pay: 'swap-horizontal', Hata: 'link', History: 'time', Settings: 'settings' };

function MainTabs() {
  return (
    <Tabs.Navigator screenOptions={({ route }) => ({
      tabBarIcon: ({ color, size }) => <Ionicons name={ICONS[route.name]} size={size} color={color} />,
      tabBarActiveTintColor: C.gold, tabBarInactiveTintColor: C.muted,
      tabBarStyle: { backgroundColor: C.surface, borderTopColor: C.line },
      headerStyle: { backgroundColor: C.bg }, headerTitleStyle: { color: C.text }, headerShadowVisible: false,
    })}>
      <Tabs.Screen name="Home" component={HomeScreen} options={{ title: 'Hicore' }} />
      <Tabs.Screen name="Pay" component={PayScreen} options={{ title: 'Pay' }} />
      <Tabs.Screen name="Hata" component={HataScreen} />
      <Tabs.Screen name="History" component={HistoryScreen} />
      <Tabs.Screen name="Settings" component={SettingsScreen} />
    </Tabs.Navigator>
  );
}

function Root() {
  const { token, ready } = useAuth();
  if (!ready) return <View style={[s.screen, { justifyContent: 'center' }]}><ActivityIndicator color={C.gold} /></View>;
  return (
    <Stack.Navigator screenOptions={{ headerStyle: { backgroundColor: C.bg }, headerTintColor: C.text, headerShadowVisible: false }}>
      {token ? (
        <>
          <Stack.Screen name="Tabs" component={MainTabs} options={{ headerShown: false }} />
          <Stack.Screen name="Confirm" component={ConfirmScreen} options={{ title: 'Confirm payment' }} />
          <Stack.Screen name="Receipt" component={ReceiptScreen} options={{ title: 'Receipt' }} />
        </>
      ) : (
        <Stack.Screen name="Auth" component={AuthScreen} options={{ headerShown: false }} />
      )}
    </Stack.Navigator>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <View style={s.shell}>
        <View style={s.shellInner}>
          <AuthProvider>
            <NavigationContainer theme={navTheme}>
              <StatusBar style="light" />
              <Root />
            </NavigationContainer>
          </AuthProvider>
        </View>
      </View>
    </SafeAreaProvider>
  );
}

/* ───────────── styles ───────────── */
const s = StyleSheet.create({
  shell: { flex: 1, alignItems: 'center', backgroundColor: C.bg },
  shellInner: { flex: 1, width: '100%', maxWidth: 480 },
  screen: { flex: 1, backgroundColor: C.bg },
  pad: { padding: 20, paddingBottom: 40 },
  brand: { color: C.gold, fontSize: 32, fontWeight: '800', letterSpacing: 0.3, marginBottom: 6 },
  big: { color: C.text, fontSize: 40, fontWeight: '800', marginBottom: 18 },
  h2: { color: C.text, fontSize: 17, fontWeight: '700', marginBottom: 12 },
  label: { color: C.muted, fontSize: 13, marginBottom: 6 },
  muted: { color: C.muted, fontSize: 14 },
  small: { color: C.muted, fontSize: 12.5, lineHeight: 18 },
  value: { color: C.text, fontSize: 15 },
  err: { color: C.bad, fontSize: 14, marginBottom: 12 },
  card: { backgroundColor: C.surface, borderRadius: 14, padding: 16, marginBottom: 16, borderWidth: 1, borderColor: C.line },
  row: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 6, gap: 12 },
  divider: { height: 1, backgroundColor: C.line, marginVertical: 10 },
  input: { backgroundColor: C.surface, borderColor: C.line, borderWidth: 1, borderRadius: 10, color: C.text, paddingHorizontal: 14, paddingVertical: 12, fontSize: 16 },
  btn: { backgroundColor: C.gold, borderRadius: 12, paddingVertical: 15, alignItems: 'center', marginTop: 4, minHeight: 50, justifyContent: 'center' },
  btnGhost: { backgroundColor: 'transparent', borderWidth: 1, borderColor: C.line },
  btnText: { color: C.goldInk, fontSize: 16, fontWeight: '700' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 18 },
  chip: { paddingHorizontal: 16, paddingVertical: 9, borderRadius: 20, borderWidth: 1, borderColor: C.line },
  chipOn: { backgroundColor: C.gold, borderColor: C.gold },
  chipText: { color: C.text, fontWeight: '600' },
  payRow: { flexDirection: 'row', alignItems: 'center', backgroundColor: C.surface, borderRadius: 12, padding: 14, marginBottom: 10, borderWidth: 1, borderColor: C.line },
});
