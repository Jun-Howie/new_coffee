if (location.pathname === '/stage' && new URLSearchParams(location.search).get('demo') !== '1') {
  document.documentElement.classList.add('stage-live');
}
