/**
 * @file array-elements.decorator.ts
 * @brief @ArrayElements 装饰器：对数组 DTO 的每个元素应用嵌套校验。
 * @description 补齐 class-validator 对数组元素逐项校验的能力，错误文案与 Java 容器元素注解一致；被 create-note.request 的图片数组使用。
 */
import { ValidationOptions, registerDecorator } from "class-validator";

/**
 * 数组元素级校验器（对应 Java Bean Validation 的容器元素约束，如
 * List<@NotBlank @Size(max=50) String>）。class-validator 本身不校验
 * 基本类型数组的元素，这里按 Java 语义逐元素校验。
 */
export function ArrayElements(
  validate: (item: unknown) => boolean,
  validationOptions?: ValidationOptions,
): PropertyDecorator {
  return function (object: object, propertyName: string | symbol): void {
    registerDecorator({
      name: "arrayElements",
      target: object.constructor,
      propertyName: propertyName as string,
      options: validationOptions,
      validator: {
        validate(value: unknown): boolean {
          if (value == null || !Array.isArray(value)) {
            return true;
          }
          return value.every(validate);
        },
      },
    });
  };
}
