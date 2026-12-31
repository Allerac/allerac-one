import { defineModule } from '../types';

// Public-facing, text-only domain. Code lives in src/app/career and skills/career.md.
export default defineModule({
  id: 'career',
  group: 'external',
  description: 'Public gianclaudiocarella.com website chatbot about Gianclaudio Carella (widget).',
  domains: ['career'],
  nav: [{ key: 'career', name: 'Career', icon: '💼', path: '/career' }],
  tools: [],
  skills: ['career.md'],
  requiredEnv: [],
});
