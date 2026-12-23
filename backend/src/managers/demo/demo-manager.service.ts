import { Injectable, Logger } from '@nestjs/common';
import { ThrowIfFailed } from 'picsur-shared/dist/types/failable';
import { ImageDBService } from '../../collections/image-db/image-db.service.js';
import { RoleDbService } from '../../collections/role-db/role-db.service.js';
import { Permission } from '../../models/constants/permissions.const.js';

@Injectable()
export class DemoManagerService {
  private readonly logger = new Logger(DemoManagerService.name);

  constructor(
    private readonly imagesService: ImageDBService,
    private readonly rolesService: RoleDbService,
  ) {}

  public async setupRoles() {
    this.logger.warn(
      'Demo mode enables guest uploads and periodically deletes all images. Revoke guest upload permission manually after disabling demo mode.',
    );
    // Could be done manually, but this makes settup up a demo instance quicker
    this.rolesService.addPermissions('guest', [Permission.ImageUpload]);
  }

  public execute() {
    this.executeAsync().catch((e) => {
      this.logger.error(`Demo cleanup failed: ${e}`);
    });
  }

  private async executeAsync() {
    this.logger.verbose('Executing demo cleanup');
    ThrowIfFailed(await this.imagesService.deleteAll(true));
  }
}
