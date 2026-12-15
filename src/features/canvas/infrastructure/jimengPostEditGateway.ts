import { jimengPostEditCommands } from '@/commands/jimengPostEdit';
import type { JimengPostEditGateway } from '../domain/jimengPostEdit';

export const jimengPostEditGateway: JimengPostEditGateway = jimengPostEditCommands;
