interface Schema { optional(): Schema; describe(description: string): Schema }
interface ObjectSchema extends Schema { passthrough(): Schema }
export interface Zod {
  string(): Schema;
  enum(values: readonly [string, ...string[]]): Schema;
  object(shape: Record<string, Schema>): ObjectSchema;
  array(item: Schema): Schema;
  boolean(): Schema;
  null(): Schema;
  record(key: Schema, value: Schema): Schema;
  union(options: readonly [Schema, Schema, ...Schema[]]): Schema;
  unknown(): Schema;
}
