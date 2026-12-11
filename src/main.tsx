import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import {PainelAdmin} from './components/PainelAdmin';
import './index.css';

const ehPainelAdmin = window.location.pathname.replace(/\/+$/, '') === '/admin';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {ehPainelAdmin ? <PainelAdmin /> : <App />}
  </StrictMode>,
);
