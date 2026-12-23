import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import * as bcrypt from 'bcrypt-ts';
import { ServerSetting } from 'picsur-shared/dist/dto/server-settings.dto';
import {
  AsyncFailable,
  Fail,
  FT,
  HasFailed,
  HasSuccess,
  IsFailure,
  Open,
} from 'picsur-shared/dist/types/failable';
import { FindResult } from 'picsur-shared/dist/types/find-result';
import { generateRandomString } from 'picsur-shared/dist/util/random';
import { makeUnique } from 'picsur-shared/dist/util/unique';
import { Raw, Repository } from 'typeorm';
import { GetServerSettingNumber } from '../../config/server-settings.js';
import { EUserBackend } from '../../database/entities/users/user.entity.js';
import { Permissions } from '../../models/constants/permissions.const.js';
import {
  DefaultRolesList,
  SoulBoundRolesList,
} from '../../models/constants/roles.const.js';
import {
  ImmutableUsersList,
  LockedLoginUsersList,
  UndeletableUsersList,
} from '../../models/constants/special-users.const.js';
import {
  SessionUser,
  toSessionUser,
} from '../../models/transformers/user.transformer.js';
import { GetCols } from '../../util/collection.js';
import { IsUniqueViolation } from '../../util/unique-violation.js';
import { ImageDBService } from '../image-db/image-db.service.js';
import { ImageFileDBService } from '../image-db/image-file-db.service.js';
import { RoleDbService } from '../role-db/role-db.service.js';

// Who makes a request, and what they may do
export interface Requester {
  user: SessionUser;
  permissions: Permissions;
}

@Injectable()
export class UserDbService {
  private readonly logger = new Logger(UserDbService.name);

  constructor(
    @InjectRepository(EUserBackend)
    private readonly usersRepository: Repository<EUserBackend>,
    private readonly rolesService: RoleDbService,
    private readonly imageDB: ImageDBService,
    private readonly imageFiles: ImageFileDBService,
  ) {}

  // Creation and deletion

  // Users without a password can only log in with OpenID Connect
  public async create(
    username: string,
    password: string | null,
    roles?: string[],
    // Add option to create "invalid" users, should only be used by system
    byPassRoleCheck?: boolean,
  ): AsyncFailable<EUserBackend> {
    // The system users have to be there, also when someone already has a name
    // that is almost the same
    const taken = byPassRoleCheck
      ? await this.exists(username)
      : await this.isTaken(username);
    if (HasFailed(taken)) return taken;
    if (taken) return Fail(FT.Conflict, 'User already exists');

    if (!byPassRoleCheck) {
      const rolesExist = await this.rolesService.assertExist(roles ?? []);
      if (HasFailed(rolesExist)) return rolesExist;
    }

    const user = new EUserBackend();
    user.username = username;
    user.hashed_password =
      password === null
        ? null
        : await bcrypt.hash(password, this.getBCryptStrength());
    if (byPassRoleCheck) {
      const rolesToAdd = roles ?? [];
      user.roles = makeUnique(rolesToAdd);
    } else {
      user.roles = this.resultingRoles(null, roles ?? []);
    }

    try {
      return await this.usersRepository.save(user);
    } catch (e) {
      if (IsUniqueViolation(e)) return Fail(FT.Conflict, 'User already exists');
      return Fail(FT.Database, e);
    }
  }

  // Deletes the user together with their images. Their api keys and
  // preferences are deleted by the database.
  public async delete(uuid: string): AsyncFailable<EUserBackend> {
    let deletedUser: EUserBackend;
    let deletedImages: string[];
    try {
      [deletedUser, deletedImages] =
        await this.usersRepository.manager.transaction(async (manager) => {
          const userToDelete = await manager.findOne(EUserBackend, {
            where: { id: uuid },
            lock: { mode: 'pessimistic_write' },
          });
          if (!userToDelete) throw Fail(FT.NotFound, 'User not found');
          if (UndeletableUsersList.includes(userToDelete.username)) {
            throw Fail(FT.Permission, 'System accounts cannot be deleted');
          }
          const images = await this.imageDB.deleteRowsOfUser(uuid, manager);
          const user = await manager.remove(userToDelete);
          return [user, images] as const;
        });
    } catch (e) {
      return IsFailure(e) ? e : Fail(FT.Database, e);
    }

    // With object storage this takes a request or two per image, which does
    // not have to hold up the response. What fails is logged, and removed by
    // the storage gc command.
    this.imageFiles.deleteStoredData(deletedImages).catch((e) => {
      this.logger.error(`Deleting the images of ${deletedUser.username}: ${e}`);
    });

    return deletedUser;
  }

  // Updating

  public async setRoles(
    uuid: string,
    roles: string[],
  ): AsyncFailable<EUserBackend> {
    const userToModify = await this.findOne(uuid);
    if (HasFailed(userToModify)) return userToModify;

    if (ImmutableUsersList.includes(userToModify.username)) {
      // Just fail silently
      this.logger.verbose('User tried to modify system user, failed silently');
      return userToModify;
    }

    // Roles the user already has were given when there was no check for this
    const current = userToModify.roles;
    const rolesExist = await this.rolesService.assertExist(
      roles.filter((role) => !current.includes(role)),
    );
    if (HasFailed(rolesExist)) return rolesExist;

    userToModify.roles = this.resultingRoles(current, roles);

    try {
      await this.usersRepository.update(
        { id: uuid },
        { roles: userToModify.roles },
      );
      return await this.findOne(uuid);
    } catch (e) {
      return Fail(FT.Database, e);
    }
  }

  // The roles a user ends up with when given these roles. Soulbound roles can
  // not be given or taken away, and new users (without current roles) get the
  // default roles.
  public resultingRoles(current: string[] | null, roles: string[]): string[] {
    const kept =
      current === null
        ? DefaultRolesList
        : current.filter((role) => SoulBoundRolesList.includes(role));
    return makeUnique([...kept, ...this.filterAddedRoles(roles)]);
  }

  public async removeRoleEveryone(role: string): AsyncFailable<true> {
    try {
      await this.usersRepository
        .createQueryBuilder('user')
        .update()
        .set({
          roles: () => 'ARRAY_REMOVE(roles, :role)',
        })
        .where('roles @> ARRAY[:role]', { role })
        .execute();
    } catch (e) {
      return Fail(FT.Database, e);
    }

    return true;
  }

  public async getPermissions(uuid: string): AsyncFailable<Permissions> {
    return Open(await this.findRequester(uuid), 'permissions');
  }

  public async updatePassword(
    uuid: string,
    password: string,
  ): AsyncFailable<EUserBackend> {
    const hash = await bcrypt.hash(password, this.getBCryptStrength());
    try {
      return await this.usersRepository.manager.transaction(async (manager) => {
        const user = await manager.findOne(EUserBackend, {
          where: { id: uuid },
          lock: { mode: 'pessimistic_write' },
        });
        if (!user) return Fail(FT.NotFound, 'User not found');
        user.hashed_password = hash;
        user.tokens_valid_after = new Date(
          Math.max(Date.now(), (user.tokens_valid_after?.getTime() ?? 0) + 1),
        );
        return await manager.save(user);
      });
    } catch (e) {
      return Fail(FT.Database, e);
    }
  }

  // For users changing their own password, which takes the current one.
  // Users without one, who log in with OpenID Connect, can set one.
  public async changePassword(
    uuid: string,
    currentPassword: string | undefined,
    newPassword: string,
  ): AsyncFailable<EUserBackend> {
    const user = await this.findOne(uuid);
    if (HasFailed(user)) return user;
    const hasPassword = await this.hasPassword(uuid);
    if (HasFailed(hasPassword)) return hasPassword;

    if (hasPassword) {
      const verified = await this.authenticate(
        user.username,
        currentPassword ?? '',
      );
      if (HasFailed(verified)) {
        if (verified.getType() === FT.Authentication) {
          return Fail(FT.Authentication, 'The current password is wrong');
        }
        return verified;
      }
    }

    return await this.updatePassword(uuid, newPassword);
  }

  public async hasPassword(uuid: string): AsyncFailable<boolean> {
    try {
      const found = await this.usersRepository.findOne({
        where: { id: uuid },
        select: { id: true, hashed_password: true },
      });
      if (!found) return Fail(FT.NotFound, 'User not found');
      return !!found.hashed_password;
    } catch (e) {
      return Fail(FT.Database, e);
    }
  }

  // Authentication

  async authenticate(
    username: string,
    password: string,
  ): AsyncFailable<EUserBackend> {
    const user = await this.findByUsername(username, true);
    if (HasFailed(user)) {
      if (user.getType() === FT.NotFound) {
        // Spend the same time as checking a real password would, so the
        // response time does not reveal which usernames exist
        await bcrypt.compare(password, await this.getDummyHash());
        return Fail(
          FT.Authentication,
          'Wrong username or password',
          user.getDebugMessage(),
        );
      } else return user;
    }

    if (LockedLoginUsersList.includes(user.username)) {
      // Error should be kept in backend
      return Fail(FT.Authentication, 'Wrong username or password');
    }

    // Users who only log in with OpenID Connect have no password, which takes
    // as long to find out as a wrong one
    if (!user.hashed_password) {
      await bcrypt.compare(password, await this.getDummyHash());
      return Fail(FT.Authentication, 'Wrong username or password');
    }
    if (!(await bcrypt.compare(password, user.hashed_password)))
      return Fail(FT.Authentication, 'Wrong username or password');

    // Issue the session for the same credential snapshot we verified.
    delete user.hashed_password;
    return user;
  }

  // Who makes a request

  public async findRequester(uuid: string): AsyncFailable<Requester> {
    return this.queryRequester('u.id = $1', uuid);
  }

  public async findRequesterByApiKey(
    keyHash: string,
  ): AsyncFailable<Requester> {
    return this.queryRequester(
      'u.id = (SELECT k."userId" FROM e_api_key_backend k WHERE k.key_hash = $1)',
      keyHash,
    );
  }

  public async findGuestRequester(): AsyncFailable<Requester> {
    return this.queryRequester('u.username = $1', 'guest');
  }

  // Every image or API request starts with this lookup, so it is a single
  // query, in plain SQL because TypeORM uses two to three times the processor
  // time for it.
  //
  // The result is not cached because revoked access must stop at once, even
  // when another process revokes it. Other servers and the command line use the
  // same database, and do not tell this process what they change. As every
  // request asks the database, changes to users and roles apply to the next
  // one, wherever they are made. A cache would need LISTEN/NOTIFY to notice
  // them right away, and would miss any made while that connection was down.
  private async queryRequester(
    condition: string,
    value: string,
  ): AsyncFailable<Requester> {
    let found: (EUserBackend & { permissions: Permissions }) | undefined;
    try {
      [found] = await this.usersRepository.query(
        `SELECT u.id, u.username, u.roles, u.tokens_valid_after,
                ARRAY(SELECT unnest(r.permissions)
                        FROM e_role_backend r
                       WHERE r.name = ANY(u.roles)
                       ORDER BY r.name) AS permissions
           FROM e_user_backend u
          WHERE ${condition}`,
        [value],
      );
    } catch (e) {
      return Fail(FT.Database, e);
    }
    if (!found) return Fail(FT.NotFound, 'User not found');

    const { permissions, ...user } = found;
    return { user: toSessionUser(user), permissions: makeUnique(permissions) };
  }

  // Listing

  public async checkUsername(username: string): AsyncFailable<{
    available: boolean;
  }> {
    const taken = await this.isTaken(username);
    if (HasFailed(taken)) return taken;
    return { available: !taken };
  }

  // Whether a new user cannot have this name. Names that only differ in case
  // are taken too, nobody should be able to pass for someone else. Logging in
  // does look at the case, as older users can have such names.
  public async isTaken(username: string): AsyncFailable<boolean> {
    try {
      return await this.usersRepository.existsBy({
        username: Raw((column) => `LOWER(${column}) = LOWER(:username)`, {
          username,
        }),
      });
    } catch (e) {
      return Fail(FT.Database, e);
    }
  }

  public async findByUsername(
    username: string,
    // Also fetch fields that aren't normally sent to the client
    // (e.g. hashed password)
    getPrivate = false,
  ): AsyncFailable<EUserBackend> {
    try {
      const found = await this.usersRepository.findOne({
        where: { username },
        select: getPrivate ? GetCols(this.usersRepository) : undefined,
      });

      if (!found) return Fail(FT.NotFound, 'User not found');
      return found;
    } catch (e) {
      return Fail(FT.Database, e);
    }
  }

  public async findOne(uuid: string): AsyncFailable<EUserBackend> {
    try {
      const found = await this.usersRepository.findOne({
        where: { id: uuid },
      });

      if (!found) return Fail(FT.NotFound, 'User not found');
      return found as EUserBackend;
    } catch (e) {
      return Fail(FT.Database, e);
    }
  }

  public async findMany(
    count: number,
    page: number,
  ): AsyncFailable<FindResult<EUserBackend>> {
    if (count < 1 || page < 0) return Fail(FT.UsrValidation, 'Invalid page');
    if (count > 100) return Fail(FT.UsrValidation, 'Too many results');

    try {
      const [users, amount] = await this.usersRepository.findAndCount({
        take: count,
        skip: count * page,
        order: { username: 'ASC' },
      });

      if (users === undefined) return Fail(FT.NotFound, 'Users not found');

      return {
        results: users,
        total: amount,
        page,
        pages: Math.ceil(amount / count),
      };
    } catch (e) {
      return Fail(FT.Database, e);
    }
  }

  public async exists(username: string): Promise<boolean> {
    return HasSuccess(await this.findByUsername(username));
  }

  // Internal

  private dummyHash: Promise<string> | undefined;
  private dummyHashStrength: number | undefined;

  private async getDummyHash(): Promise<string> {
    const strength = this.getBCryptStrength();
    if (this.dummyHash === undefined || this.dummyHashStrength !== strength) {
      this.dummyHashStrength = strength;
      this.dummyHash = bcrypt.hash(generateRandomString(32), strength);
    }
    return this.dummyHash;
  }

  private filterAddedRoles(roles: string[]): string[] {
    const filteredRoles = roles.filter(
      (role) => !SoulBoundRolesList.includes(role),
    );

    return filteredRoles;
  }

  private getBCryptStrength(): number {
    return GetServerSettingNumber(ServerSetting.BCryptStrength);
  }
}
