import { Directive } from '@angular/core';
import { AbstractControl, NG_VALIDATORS, ValidationErrors, Validator } from '@angular/forms';
import { cumplePoliticaContrasena } from '../utils/contrasena.util';

@Directive({
  selector: '[appPoliticaContrasena]',
  standalone: true,
  providers: [
    {
      provide: NG_VALIDATORS,
      useExisting: PoliticaContrasenaDirective,
      multi: true
    }
  ]
})
export class PoliticaContrasenaDirective implements Validator {
  validate(control: AbstractControl): ValidationErrors | null {
    const valor = control.value;
    if (typeof valor !== 'string' || valor.length === 0) {
      return null;
    }
    return cumplePoliticaContrasena(valor) ? null : { politicaContrasena: true };
  }
}
