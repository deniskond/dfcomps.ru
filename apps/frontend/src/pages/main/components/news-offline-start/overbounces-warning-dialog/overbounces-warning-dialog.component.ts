import { ChangeDetectionStrategy, Component, Inject } from '@angular/core';
import { MAT_DIALOG_DATA, MatDialogRef } from '@angular/material/dialog';
import { Languages } from '@dfcomps/contracts';
import { Observable } from 'rxjs';
import { LanguageService } from '~shared/services/language/language.service';

@Component({
  selector: 'app-overbounces-warning-dialog',
  templateUrl: './overbounces-warning-dialog.component.html',
  styleUrls: ['./overbounces-warning-dialog.component.less'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  standalone: false,
})
export class OverbouncesWarningDialogComponent {
  public language$: Observable<Languages> = this.languageService.getLanguage$();
  public languages = Languages;

  constructor(
    @Inject(MAT_DIALOG_DATA) public overbounceTimes: string[],
    private dialogRef: MatDialogRef<OverbouncesWarningDialogComponent>,
    private languageService: LanguageService,
  ) {}

  public closeDialog(): void {
    this.dialogRef.close();
  }
}
