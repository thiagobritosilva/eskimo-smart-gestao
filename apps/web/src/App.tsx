import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import type { ReactNode } from 'react';

/** Produtos, Estoque e Inventário viraram uma tela só: links antigos (/produtos?busca=…&id=…) seguem funcionando. */
function ToStockHub() {
  const { search } = useLocation();
  return <Navigate to={`/estoque${search || ''}`} replace />;
}
import { useAuth } from './lib/auth';
import { AppLayout } from './layout/AppLayout';
import { Spinner } from './components/ui';
import { LoginPage } from './pages/LoginPage';
import { ForcePasswordChangePage } from './pages/ForcePasswordChangePage';
import { DashboardPage } from './pages/DashboardPage';
import { IfoodPage } from './pages/IfoodPage';
import { WholesalePage } from './pages/WholesalePage';
import { CalendarPage } from './pages/CalendarPage';
import { ExternalPage } from './pages/ExternalPage';
import { TimeclockPage } from './pages/TimeclockPage';
import { SignupPage } from './pages/SignupPage';
import { QuickStartPage } from './components/quick-start';
import { UsersPage } from './pages/UsersPage';
import { AuditPage } from './pages/AuditPage';
import { SettingsPage } from './pages/SettingsPage';
import { ProfilePage } from './pages/ProfilePage';
import { ComingSoonPage } from './pages/ComingSoonPage';
import { FreezersPage } from './pages/FreezersPage';
import { LocationDetailPage } from './pages/LocationDetailPage';
import { CartsPage } from './pages/CartsPage';
import { NotificationsPage } from './pages/NotificationsPage';
import { PosPage } from './pages/PosPage';
import { ReportsPage, ReportViewPage } from './pages/ReportsPage';
import { StockHubPage } from './pages/StockHubPage';
import { InventoryCountPage } from './pages/InventoryPages';
import { FinancePage } from './pages/FinancePage';
import { PurchasesPage } from './pages/PurchasesPage';
import { PurchaseOrderPage } from './pages/PurchaseOrderPage';
import { PdvPage } from './pages/PdvPage';
import { ProfitabilityPage } from './pages/ProfitabilityPage';
import SalesAnalysisPage from './pages/SalesAnalysisPage';

function Protected({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading) return <div className="flex min-h-screen items-center justify-center"><Spinner className="h-8 w-8" /></div>;
  if (!user) return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  if (user.mustChangePassword) return <ForcePasswordChangePage />;
  return <>{children}</>;
}

function RequirePermission({ permission, children }: { permission: string; children: ReactNode }) {
  const { can } = useAuth();
  if (!can(permission)) {
    return <div className="card p-8 text-center text-sm text-slate-500">Você não tem permissão para acessar este módulo.</div>;
  }
  return <>{children}</>;
}

/** Início: quem tem dashboard vê o dashboard; os demais (ex.: caixa) veem os atalhos de Ponto e Caixa. */
function Home() {
  const { can } = useAuth();
  return can('dashboard.view') ? <DashboardPage /> : <QuickStartPage />;
}

const FUTURE = [
  { path: 'assistente', title: 'Assistente IA', phase: 6, perm: 'ai.chat', desc: 'Consultas em linguagem natural via Claude e ChatGPT, somente leitura, sobre os dados reais da loja.' },
];

export function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      {/* cadastro pelo link enviado pelo Proprietário (público; o acesso só é liberado após aprovação) */}
      <Route path="/cadastro/:token" element={<SignupPage />} />
      {/* frente de caixa em tela cheia (sem o menu lateral) */}
      <Route path="/caixa" element={<Protected><RequirePermission permission="pos.operate"><PosPage /></RequirePermission></Protected>} />
      <Route element={<Protected><AppLayout /></Protected>}>
        <Route index element={<Home />} />
        <Route path="usuarios" element={<RequirePermission permission="users.view"><UsersPage /></RequirePermission>} />
        <Route path="auditoria" element={<RequirePermission permission="audit.view"><AuditPage /></RequirePermission>} />
        <Route path="configuracoes" element={<RequirePermission permission="settings.manage"><SettingsPage /></RequirePermission>} />
        <Route path="perfil" element={<ProfilePage />} />
        <Route path="produtos" element={<ToStockHub />} />
        <Route path="freezers" element={<RequirePermission permission="stock.view"><FreezersPage /></RequirePermission>} />
        <Route path="relatorios" element={<RequirePermission permission="reports.view"><ReportsPage /></RequirePermission>} />
        <Route path="relatorios/:key" element={<RequirePermission permission="reports.view"><ReportViewPage /></RequirePermission>} />
        <Route path="notificacoes" element={<RequirePermission permission="alerts.view"><NotificationsPage /></RequirePermission>} />
        <Route path="agenda" element={<CalendarPage />} />
        <Route path="ponto" element={<RequirePermission permission="timeclock.punch"><TimeclockPage /></RequirePermission>} />
        <Route path="vendas-externas" element={<RequirePermission permission="external.operate"><ExternalPage /></RequirePermission>} />
        <Route path="vendas-clientes" element={<RequirePermission permission="wholesale.manage"><WholesalePage /></RequirePermission>} />
        <Route path="ifood" element={<RequirePermission permission="ifood.operate"><IfoodPage /></RequirePermission>} />
        <Route path="carrinhos" element={<RequirePermission permission="stock.view"><CartsPage /></RequirePermission>} />
        <Route path="carrinhos/:id" element={<RequirePermission permission="stock.view"><LocationDetailPage /></RequirePermission>} />
        <Route path="freezers/:id" element={<RequirePermission permission="stock.view"><LocationDetailPage /></RequirePermission>} />
        <Route path="pdv" element={<RequirePermission permission="sales.view"><PdvPage /></RequirePermission>} />
        <Route path="compras" element={<RequirePermission permission="purchases.view"><PurchasesPage /></RequirePermission>} />
        <Route path="compras/pedidos/:id" element={<RequirePermission permission="purchases.view"><PurchaseOrderPage /></RequirePermission>} />
        <Route path="financeiro" element={<RequirePermission permission="finance.view"><FinancePage /></RequirePermission>} />
        <Route path="analise-vendas" element={<RequirePermission permission="sales.view"><SalesAnalysisPage /></RequirePermission>} />
        <Route path="indicadores" element={<RequirePermission permission="products.view_cost"><ProfitabilityPage /></RequirePermission>} />
        <Route path="estoque" element={<RequirePermission permission="stock.view"><StockHubPage /></RequirePermission>} />
        <Route path="inventario" element={<Navigate to="/estoque?aba=contagens" replace />} />
        <Route path="inventario/:id" element={<RequirePermission permission="stock.view"><InventoryCountPage /></RequirePermission>} />
        {FUTURE.map((f) => (
          <Route key={f.path} path={f.path} element={<RequirePermission permission={f.perm}><ComingSoonPage title={f.title} phase={f.phase} description={f.desc} /></RequirePermission>} />
        ))}
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}
