'use strict';

const get = id => document.getElementById(id);
const message = get('message');
const signIn = get('sign-in');
const watchlist = get('watchlist');
const emailForm = get('email-form');
const codeForm = get('code-form');
const emailField = get('email');
const codeField = get('code');
const tickerField = get('ticker');
const toggleButton = get('toggle-reports');
let challenge, requestedEmail, active, working = false;

function announce(text, error = false) {
  message.textContent = text;
  message.classList.toggle('error', error);
}

async function api(path = '', body) {
  const response = await fetch('/api/watchlist' + path, body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result || typeof result !== 'object' || Array.isArray(result)) {
    throw Object.assign(new Error(result?.message || 'The watchlist service may still be starting. Try again shortly.'), {
      status: response.status,
    });
  }
  return result;
}

function showSignIn() {
  watchlist.hidden = true;
  signIn.hidden = false;
  emailForm.hidden = false;
  codeForm.hidden = true;
  codeForm.reset();
  challenge = null;
}

function render(user) {
  active = user.active;
  signIn.hidden = true;
  watchlist.hidden = false;
  get('account-email').textContent = user.email;
  const badge = get('report-state');
  badge.textContent = active ? 'Active' : 'Paused';
  badge.classList.toggle('paused', !active);
  toggleButton.textContent = active ? 'Pause reports' : 'Resume reports';
  get('count').textContent = user.stocks.length + (user.stocks.length === 1 ? ' stock' : ' stocks');
  get('empty').hidden = user.stocks.length > 0;
  const list = get('stocks');
  list.replaceChildren();
  for (const ticker of user.stocks) {
    const row = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = ticker;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'text-button';
    remove.textContent = 'Remove';
    remove.setAttribute('aria-label', 'Remove ' + ticker);
    remove.addEventListener('click', () => perform(remove, async () => {
      render(await api('/edit', { action: 'remove', ticker }));
      announce(ticker + ' removed.');
      tickerField.focus();
    }));
    row.append(name, remove);
    list.append(row);
  }
}

async function perform(button, operation) {
  if (working) return;
  working = true;
  if (button) button.disabled = true;
  announce('Working…');
  try {
    await operation();
  } catch (error) {
    if (error.status === 401) {
      showSignIn();
      emailField.focus();
    }
    announce(error.message, true);
  } finally {
    if (button) button.disabled = false;
    working = false;
  }
}

async function requestCode(email) {
  const result = await api('/code', { email });
  challenge = result.challenge;
  requestedEmail = email;
  emailForm.hidden = true;
  codeForm.hidden = false;
  get('code-help').textContent = 'Sent to ' + requestedEmail + '. The code expires in 10 minutes.';
  codeField.value = '';
  codeField.focus();
  announce('Check your inbox for the code.');
}

emailForm.addEventListener('submit', event => {
  event.preventDefault();
  perform(event.submitter, () => requestCode(emailField.value));
});
get('resend').addEventListener('click', event => perform(event.currentTarget, () => requestCode(requestedEmail)));
get('change-email').addEventListener('click', () => {
  if (working) return;
  showSignIn();
  announce('');
  emailField.focus();
});
codeForm.addEventListener('submit', event => {
  event.preventDefault();
  perform(event.submitter, async () => {
    if (challenge) {
      await api('/verify', { challenge, code: codeField.value });
      challenge = null; // Verification succeeded; a failed watchlist load can retry the session.
    }
    render(await api());
    announce('Email verified.');
    tickerField.focus();
  });
});
get('ticker-form').addEventListener('submit', event => {
  event.preventDefault();
  if (working) return;
  const ticker = tickerField.value.trim();
  if (!/\.(NS|NSE|BO|BSE)$/i.test(ticker)) {
    announce('Enter an NSE ticker like RELIANCE.NS or a BSE scrip code like 500325.BO.', true);
    tickerField.focus();
    return;
  }
  perform(event.submitter, async () => {
    render(await api('/edit', { action: 'add', ticker, companyName: get('company-name').value }));
    event.target.reset();
    announce('Watchlist saved.');
    tickerField.focus();
  });
});
toggleButton.addEventListener('click', () => perform(toggleButton, async () => {
  render(await api('/edit', { action: active ? 'pause' : 'resume' }));
  announce(active ? 'Reports resumed.' : 'Reports paused.');
}));
get('sign-out').addEventListener('click', event => perform(event.currentTarget, async () => {
  await api('/logout', {});
  showSignIn();
  announce('Signed out.');
  emailField.focus();
}));

api().then(user => { render(user); announce(''); }).catch(error => {
  showSignIn();
  announce(error.status === 401 ? '' : error.message, error.status !== 401);
});
