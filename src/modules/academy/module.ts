import { defineModule } from '../types';

// Public-facing, text-only domain. Code lives in src/app/academy and skills/academy.md.
export default defineModule({
  id: 'academy',
  group: 'external',
  description: 'Allerac Academy tutor: lesson help for students (website widget).',
  domains: ['academy'],
  nav: [{ key: 'academy', name: 'Academy Tutor', icon: '🎓', path: '/academy' }],
  tools: [],
  skills: ['academy.md'],
  requiredEnv: [],
});
